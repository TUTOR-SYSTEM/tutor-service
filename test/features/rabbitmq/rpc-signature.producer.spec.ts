import { of, throwError } from 'rxjs';
import { RmqRecord } from '@nestjs/microservices';
import { verifyRpcSignature } from '@packages/helpers/rpc-signature.helper';
import { RmqProducer } from '../../../src/features/rabbitmq/rmq.producer';

const SECRET = 'x'.repeat(40);

function makeClient() {
  return { send: jest.fn(() => of('ok')), emit: jest.fn(() => of(undefined)), close: jest.fn() };
}

/** Data of the RmqRecord the producer handed to the client. */
function dataOf(call: unknown[]): Record<string, unknown> {
  return (call[1] as RmqRecord<Record<string, unknown>>).data;
}

describe('RmqProducer rpcSig signing (third-service replay guard)', () => {
  let user: ReturnType<typeof makeClient>;
  let tutor: ReturnType<typeof makeClient>;
  let third: ReturnType<typeof makeClient>;
  let producer: RmqProducer;

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    process.env.RPC_KEY_TUTOR_THIRD = SECRET;
    user = makeClient();
    tutor = makeClient();
    third = makeClient();
    producer = new RmqProducer(user as never, tutor as never, third as never);
  });

  afterEach(() => {
    delete process.env.RPC_KEY_TUTOR_THIRD;
    delete process.env.RPC_ACTOR_SECRET;
    jest.restoreAllMocks();
  });

  // The replay counter main.ts claims through third: third refuses it unless signed.
  it('signs redis.incr on the rpc-actor-replay counter and the MAC verifies', async () => {
    await producer.send(
      'redis.incr',
      { key: 'rpc-actor-replay:bind', windowSeconds: 300 },
      1000,
      0,
    );
    const data = dataOf(third.send.mock.calls[0]);
    expect(typeof data.rpcSig).toBe('string');
    expect(verifyRpcSignature('redis.incr', data, SECRET)).toBe(true);
  });

  it('signs email.* messages', async () => {
    await producer.send('email.send', { to: 'a@b.test' }, 1000, 0);
    expect(verifyRpcSignature('email.send', dataOf(third.send.mock.calls[0]), SECRET)).toBe(true);
  });

  it('leaves non-sensitive redis keys and other patterns unsigned', async () => {
    await producer.send('redis.get', { key: 'session:u1:s1' }, 1000, 0);
    await producer.send('user.linkStudentsToTutor', { classId: 'c1', studentIds: [] }, 1000, 0);
    expect(dataOf(third.send.mock.calls[0]).rpcSig).toBeUndefined();
    expect(dataOf(user.send.mock.calls[0]).rpcSig).toBeUndefined();
  });

  it('re-signs every retry, so the replay guard never sees the same rpcSig twice', async () => {
    third.send
      .mockReturnValueOnce(throwError(() => new Error('transient')))
      .mockReturnValueOnce(of('ok'));
    await expect(producer.send('email.send', { to: 'a@b.test' })).resolves.toBe('ok');
    expect(third.send).toHaveBeenCalledTimes(2);
    const first = dataOf(third.send.mock.calls[0]);
    const second = dataOf(third.send.mock.calls[1]);
    expect(second.rpcSig).not.toBe(first.rpcSig);
    expect(verifyRpcSignature('email.send', second, SECRET)).toBe(true);
    const headersOf = (call: unknown[]) => (call[1] as RmqRecord<unknown>).options?.headers;
    expect(headersOf(third.send.mock.calls[1])).toEqual(headersOf(third.send.mock.calls[0]));
  });

  it('re-seals the identity of a notification.* message on retry', async () => {
    third.send
      .mockReturnValueOnce(throwError(() => new Error('transient')))
      .mockReturnValueOnce(of('ok'));
    await producer.send('notification.getAll', { userId: 'u1', role: 'TUTOR', title: 't' });
    const first = dataOf(third.send.mock.calls[0]);
    const second = dataOf(third.send.mock.calls[1]);
    expect(typeof first.identityBind).toBe('string');
    expect(second.identityBind).not.toBe(first.identityBind);
  });

  it('does not retry notification.create, which may already have been delivered', async () => {
    third.send.mockReturnValue(throwError(() => new Error('amqp://u:p@broker down')));
    await expect(
      producer.send('notification.create', { userId: 'u1', role: 'TUTOR', title: 't' }),
    ).rejects.toMatchObject({ response: { message: 'INTERNAL_SERVER_ERROR' } });
    expect(third.send).toHaveBeenCalledTimes(1);
  });

  it('gives two identical messages sent in the same millisecond different signatures', async () => {
    const spy = jest.spyOn(Date, 'now').mockReturnValue(1_900_000_000_000);
    try {
      await producer.send('email.send', { to: 'a@b.test' });
      await producer.send('email.send', { to: 'a@b.test' });
    } finally {
      spy.mockRestore();
    }
    const first = dataOf(third.send.mock.calls[0]);
    const second = dataOf(third.send.mock.calls[1]);
    expect(second.rpcSig).not.toBe(first.rpcSig);
    expect(second.rpcSigTs).toBeGreaterThan(first.rpcSigTs as number);
  });

  it('refuses to send a signed message without a key for third', async () => {
    delete process.env.RPC_KEY_TUTOR_THIRD;
    delete process.env.RPC_ACTOR_SECRET;
    await expect(producer.send('email.send', {})).rejects.toThrow(
      'RPC_KEY_TUTOR_THIRD must be set',
    );
    expect(third.send).not.toHaveBeenCalled();
  });
});
