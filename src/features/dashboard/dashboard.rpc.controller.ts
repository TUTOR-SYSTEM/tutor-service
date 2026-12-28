import { Controller, UseFilters } from '@nestjs/common';
import { parseRpcPayload } from '@packages/pipes';
import { RpcExceptionFilter } from '@packages/filters';
import { actorPayloadSchema } from '@packages/entities/rpc/rpc-payload.schema';
import { MessagePattern, Payload } from '@nestjs/microservices';
import { DashboardService } from './dashboard.service';

/**
 * Message-pattern mirror of `DashboardController` — reached only by the gateway's `TUTOR_SERVICE`
 * `ClientProxy` over RabbitMQ. Delegates to the same, unmodified
 * `DashboardService` the HTTP controller uses; no business logic lives here.
 */
@Controller()
@UseFilters(RpcExceptionFilter)
export class DashboardRpcController {
  constructor(private readonly dashboardService: DashboardService) {}

  @MessagePattern('dashboard.overview')
  overview(@Payload() raw: unknown) {
    const payload = parseRpcPayload(actorPayloadSchema, raw);
    return this.dashboardService.getOverview(payload.userId, payload.role);
  }
}
