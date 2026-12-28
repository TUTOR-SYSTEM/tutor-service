import { Controller, UseFilters } from '@nestjs/common';
import { MessagePattern, Payload } from '@nestjs/microservices';
import { ExerciseService } from './exercise.service';
import { parseRpcPayload } from '@packages/pipes';
import { RpcExceptionFilter } from '@packages/filters';
import {
  exerciseCreatePayloadSchema,
  exerciseFileAccessPayloadSchema,
  exerciseGetAllPayloadSchema,
  exerciseGradePayloadSchema,
  exerciseIdPayloadSchema,
  exerciseResubmitPayloadSchema,
  exerciseSubmitPayloadSchema,
} from '@packages/entities/rpc/rpc-payload.schema';

/**
 * Message-pattern mirror of `ExerciseController` — reached only by the gateway's `TUTOR_SERVICE`
 * `ClientProxy` over RabbitMQ. Delegates to the same, unmodified
 * `ExerciseService` the HTTP controller uses; no business logic lives here.
 */
@Controller()
@UseFilters(RpcExceptionFilter)
export class ExerciseRpcController {
  constructor(private readonly exerciseService: ExerciseService) {}

  @MessagePattern('exercise.create')
  create(@Payload() payload: unknown) {
    return this.exerciseService.createExerciseService(
      parseRpcPayload(exerciseCreatePayloadSchema, payload),
    );
  }

  @MessagePattern('exercise.getAll')
  getAll(@Payload() payload: unknown) {
    return this.exerciseService.getExercisesService(
      parseRpcPayload(exerciseGetAllPayloadSchema, payload),
    );
  }

  @MessagePattern('exercise.getById')
  getById(@Payload() payload: unknown) {
    return this.exerciseService.getExerciseService(
      parseRpcPayload(exerciseIdPayloadSchema, payload),
    );
  }

  @MessagePattern('exercise.submit')
  submit(@Payload() payload: unknown) {
    return this.exerciseService.submitExerciseService(
      parseRpcPayload(exerciseSubmitPayloadSchema, payload),
    );
  }

  @MessagePattern('exercise.startGrading')
  startGrading(@Payload() payload: unknown) {
    return this.exerciseService.startGradingService(
      parseRpcPayload(exerciseIdPayloadSchema, payload),
    );
  }

  @MessagePattern('exercise.grade')
  grade(@Payload() payload: unknown) {
    return this.exerciseService.gradeExerciseService(
      parseRpcPayload(exerciseGradePayloadSchema, payload),
    );
  }

  @MessagePattern('exercise.requestResubmit')
  requestResubmit(@Payload() payload: unknown) {
    return this.exerciseService.requestResubmitService(
      parseRpcPayload(exerciseResubmitPayloadSchema, payload),
    );
  }

  /** Gateway → kiểm tra quyền tải file trước khi xin presigned URL từ service upload. */
  @MessagePattern('exercise.fileAccess')
  fileAccess(@Payload() payload: unknown) {
    return this.exerciseService.canAccessFileService(
      parseRpcPayload(exerciseFileAccessPayloadSchema, payload),
    );
  }
}
