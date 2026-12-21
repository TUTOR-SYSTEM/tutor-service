import { ForbiddenException } from '@nestjs/common';
import { FileAccessService } from 'src/database/file-access.service';
import { createPrismaMock, PrismaMock } from '../support/prisma.mock';

const USER_ID = '11111111-1111-4111-8111-111111111111';

describe('FileAccessService', () => {
  let prisma: PrismaMock;
  let service: FileAccessService;
  let rmq: { send: jest.Mock };

  // upload.owner reply from third-service: the owner metadata of the object, or null
  const ownerIs = (owner: string | null) => rmq.send.mockResolvedValue({ owner });

  beforeEach(() => {
    prisma = createPrismaMock();
    rmq = { send: jest.fn() };
    service = new FileAccessService(prisma as never, rmq as never);
  });

  it('lets an admin attach any key without querying', async () => {
    await expect(
      service.assertKeysUsable({ files: [{ key: 'k' }], userId: USER_ID, role: 'ADMIN' }),
    ).resolves.toBeUndefined();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('accepts a brand-new key that the same user uploaded', async () => {
    prisma.$queryRaw.mockResolvedValueOnce([{ ok: false }]);
    ownerIs(USER_ID);

    await expect(
      service.assertKeysUsable({ files: [{ key: 'new' }], userId: USER_ID, role: 'TUTOR' }),
    ).resolves.toBeUndefined();
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    expect(rmq.send).toHaveBeenCalledWith('upload.owner', { key: 'new' }, 5000, 0);
  });

  it('rejects a brand-new key uploaded by someone else (S9)', async () => {
    prisma.$queryRaw.mockResolvedValueOnce([{ ok: false }]);
    ownerIs('22222222-2222-4222-8222-222222222222');

    await expect(
      service.assertKeysUsable({ files: [{ key: 'theirs-new' }], userId: USER_ID, role: 'TUTOR' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('rejects a brand-new key with no owner, or when the owner lookup fails (fail closed)', async () => {
    prisma.$queryRaw.mockResolvedValue([{ ok: false }]);
    ownerIs(null);
    await expect(
      service.assertKeysUsable({ files: [{ key: 'anon' }], userId: USER_ID, role: 'TUTOR' }),
    ).rejects.toBeInstanceOf(ForbiddenException);

    rmq.send.mockRejectedValue(new Error('NotFound'));
    await expect(
      service.assertKeysUsable({ files: [{ key: 'missing' }], userId: USER_ID, role: 'TUTOR' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('accepts a referenced key the user can already read', async () => {
    prisma.$queryRaw.mockResolvedValueOnce([{ ok: true }]).mockResolvedValueOnce([{ ok: true }]);

    await expect(
      service.assertKeysUsable({ files: [{ key: 'mine' }], userId: USER_ID, role: 'TUTOR' }),
    ).resolves.toBeUndefined();
  });

  it("rejects a referenced key that belongs to someone else's file", async () => {
    prisma.$queryRaw.mockResolvedValueOnce([{ ok: true }]).mockResolvedValueOnce([{ ok: false }]);

    await expect(
      service.assertKeysUsable({ files: [{ key: 'theirs' }], userId: USER_ID, role: 'STUDENT' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('checks each distinct key once and ignores empty entries', async () => {
    prisma.$queryRaw.mockResolvedValue([{ ok: false }]);
    ownerIs(USER_ID);

    await service.assertKeysUsable({
      files: [{ key: 'a' }, { key: 'a' }, null, { key: '' }, {}],
      userId: USER_ID,
      role: 'TUTOR',
    });

    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    expect(rmq.send).toHaveBeenCalledTimes(1);
  });

  it('canAccess is always true for an admin', async () => {
    await expect(service.canAccess({ key: 'k', userId: USER_ID, role: 'ADMIN' })).resolves.toBe(
      true,
    );
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });
});
