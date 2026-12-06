import { Controller } from '@nestjs/common';
import { MessagePattern, Payload } from '@nestjs/microservices';
import type { SaveApiRouteResultDto } from '@packages/entities/api-routes';
import {
  apiRoutesCatalogPayloadSchema,
  apiRoutesGetResultsPayloadSchema,
  apiRoutesSaveResultPayloadSchema,
} from '@packages/entities/rpc/rpc-payload.schema';
import { parseRpcPayload } from '@packages/pipes';
import { RpcExceptionFilter } from '@packages/filters';
import { UseFilters } from '@nestjs/common';
import { ApiRoutesService } from './api-routes.service';

/** Message-pattern cho gateway (RMQ). Validate payload rồi chuyển tiếp sang service. */
@Controller()
@UseFilters(RpcExceptionFilter)
export class ApiRoutesRpcController {
  constructor(private readonly service: ApiRoutesService) {}

  @MessagePattern('apiRoutes.getResults')
  getResults(@Payload() payload: unknown) {
    const parsed = parseRpcPayload(apiRoutesGetResultsPayloadSchema, payload);
    return this.service.getResults({ role: parsed.role ?? undefined });
  }

  @MessagePattern('apiRoutes.getCatalog')
  getCatalog(@Payload() payload?: unknown) {
    const parsed = parseRpcPayload(apiRoutesCatalogPayloadSchema, payload);
    return this.service.getCatalog({ role: parsed?.role ?? undefined });
  }

  @MessagePattern('apiRoutes.saveResult')
  saveResult(@Payload() payload: unknown) {
    const parsed = parseRpcPayload(apiRoutesSaveResultPayloadSchema, payload);
    const data: SaveApiRouteResultDto = parsed.data;
    return this.service.saveResult({
      userId: parsed.userId,
      role: parsed.role ?? undefined,
      routeId: parsed.routeId,
      data,
    });
  }
}
