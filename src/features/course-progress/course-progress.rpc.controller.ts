import { BadRequestException, Controller, UseFilters } from '@nestjs/common';
import { parseRpcPayload } from '@packages/pipes';
import { RpcExceptionFilter } from '@packages/filters';
import { actorPayloadSchema } from '@packages/entities/rpc/rpc-payload.schema';
import { MessagePattern, Payload } from '@nestjs/microservices';
import {
  courseProgressSyncSchema,
  type CourseProgressSnapshot,
} from '@packages/entities/course-progress';
import { ERROR_MESSAGES } from '../../data/constants';
import { CourseProgressService } from './course-progress.service';

/** Message-pattern cho gateway (RMQ). Chỉ validate payload rồi gọi service. */
@Controller()
@UseFilters(RpcExceptionFilter)
export class CourseProgressRpcController {
  constructor(private readonly service: CourseProgressService) {}

  @MessagePattern('courseProgress.getResults')
  getResults(@Payload() payload: unknown) {
    const { userId } = parseRpcPayload(actorPayloadSchema, payload);
    return this.service.getResults({ userId });
  }

  @MessagePattern('courseProgress.sync')
  sync(@Payload() payload: { userId: string; data: CourseProgressSnapshot }) {
    const parsed = courseProgressSyncSchema.safeParse(payload);
    if (!parsed.success) throw new BadRequestException(ERROR_MESSAGES.COURSE_PROGRESS_INVALID);
    return this.service.sync(parsed.data);
  }
}
