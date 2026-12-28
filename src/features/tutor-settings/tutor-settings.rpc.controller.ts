import { Controller, UseFilters } from '@nestjs/common';
import { parseRpcPayload } from '@packages/pipes';
import { RpcExceptionFilter } from '@packages/filters';
import {
  actorPayloadSchema,
  paymentSettingsPayloadSchema,
  teachingSettingsPayloadSchema,
} from '@packages/entities/rpc/rpc-payload.schema';
import { MessagePattern, Payload } from '@nestjs/microservices';
import { TutorSettingsService } from './tutor-settings.service';

/** Message-pattern handlers reached through the gateway's TUTOR_SERVICE client. */
@Controller()
@UseFilters(RpcExceptionFilter)
export class TutorSettingsRpcController {
  constructor(private readonly service: TutorSettingsService) {}

  @MessagePattern('settings.teachingGet')
  get(@Payload() raw: unknown) {
    const payload = parseRpcPayload(actorPayloadSchema, raw) as unknown as { userId: string };
    return this.service.getTeachingSettingsService(payload);
  }

  @MessagePattern('settings.teachingUpdate')
  update(@Payload() raw: unknown) {
    const payload = parseRpcPayload(teachingSettingsPayloadSchema, raw);
    return this.service.updateTeachingSettingsService(payload);
  }

  @MessagePattern('settings.paymentGet')
  getPayment(@Payload() raw: unknown) {
    const payload = parseRpcPayload(actorPayloadSchema, raw) as unknown as { userId: string };
    return this.service.getPaymentSettingsService(payload);
  }

  @MessagePattern('settings.paymentUpdate')
  updatePayment(@Payload() raw: unknown) {
    const payload = parseRpcPayload(paymentSettingsPayloadSchema, raw);
    return this.service.updatePaymentSettingsService(payload);
  }
}
