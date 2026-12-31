import { Controller, UseFilters } from '@nestjs/common';
import { MessagePattern, Payload } from '@nestjs/microservices';
import { SessionService } from './session.service';
import { parseRpcPayload } from '@packages/pipes';
import { RpcExceptionFilter } from '@packages/filters';
import {
  sessionCreateBulkPayloadSchema,
  sessionCreatePayloadSchema,
  sessionGetAllPayloadSchema,
  sessionGetByClassPayloadSchema,
  sessionIdPayloadSchema,
  sessionUpdatePayloadSchema,
} from '@packages/entities/rpc/rpc-payload.schema';

/**
 * Message-pattern mirror of `SessionController` — reached only by the gateway's `TUTOR_SERVICE`
 * `ClientProxy` over RabbitMQ. Delegates to the same, unmodified
 * `SessionService` the HTTP controller uses; no business logic lives here.
 */
@Controller()
@UseFilters(RpcExceptionFilter)
export class SessionRpcController {
  constructor(private readonly sessionService: SessionService) {}

  @MessagePattern('session.create')
  create(@Payload() payload: unknown) {
    return this.sessionService.createSessionService(
      parseRpcPayload(sessionCreatePayloadSchema, payload),
    );
  }

  @MessagePattern('session.createBulk')
  createBulk(@Payload() payload: unknown) {
    return this.sessionService.createSessionsService(
      parseRpcPayload(sessionCreateBulkPayloadSchema, payload),
    );
  }

  @MessagePattern('session.getAll')
  getAll(@Payload() payload: unknown) {
    return this.sessionService.getSessionsService(
      parseRpcPayload(sessionGetAllPayloadSchema, payload),
    );
  }

  @MessagePattern('session.getByClass')
  getByClass(@Payload() payload: unknown) {
    return this.sessionService.getSessionsByClassService(
      parseRpcPayload(sessionGetByClassPayloadSchema, payload),
    );
  }

  @MessagePattern('session.getById')
  getById(@Payload() payload: unknown) {
    return this.sessionService.getSessionService(parseRpcPayload(sessionIdPayloadSchema, payload));
  }

  @MessagePattern('session.update')
  update(@Payload() payload: unknown) {
    return this.sessionService.updateSessionService(
      parseRpcPayload(sessionUpdatePayloadSchema, payload),
    );
  }

  @MessagePattern('session.delete')
  del(@Payload() payload: unknown) {
    return this.sessionService.delSessionService(parseRpcPayload(sessionIdPayloadSchema, payload));
  }
}
