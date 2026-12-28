import { z } from 'zod';
import { checkUuidValid } from '@packages/helpers/generate.helper';
import {
  addStudentsSchema,
  createClassSchema,
  getClassesQuerySchema,
  updateClassSchema,
} from '@packages/entities/class/class.schema';
import {
  createCurriculumSchema,
  createChapterSchema,
  createLessonBodySchema,
  getChaptersQuerySchema,
  getCurriculumsQuerySchema,
  getLessonsQuerySchema,
  updateChapterSchema,
  updateCurriculumSchema,
  updateLessonSchema,
} from '@packages/entities/curriculum/curriculum.schema';
import {
  createScheduleSchema,
  createSchedulesSchema,
  getSchedulesSchema,
  updateScheduleSchema,
} from '@packages/entities/schedule/schedule.schema';
import {
  createTuitionSchema,
  getTuitionsQuerySchema,
  updateTuitionSchema,
} from '@packages/entities/tuition/tuition.schema';
import { upsertAttendanceSchema } from '@packages/entities/attendance/attendance.schema';
import {
  createSessionSchema,
  createSessionsSchema,
  getSessionsSchema,
  updateSessionSchema,
} from '@packages/entities/session/session.schema';
import {
  createExerciseSchema,
  getExerciseQuerySchema,
  gradeExerciseSchema,
  requestResubmitExerciseSchema,
  submitExerciseSchema,
} from '@packages/entities/exercise/exercise.schema';

/**
 * Schemas for the payloads the gateway sends over RMQ (`tutor_queue`). Every RPC handler parses
 * its payload with one of these before it reaches a service, so a malformed or unexpected field
 * fails here (422 relayed by RpcExceptionFilter) instead of reaching the business logic. The
 * `data`/`query` parts reuse the same schemas the HTTP routes validate with.
 *
 * `userId`/`role` are the identity the gateway forwards from the verified JWT (CONTRACT C4).
 * Their shape is checked here; whether a service needs them is still decided by that service.
 */
const uuid = z.string().refine((value) => checkUuidValid({ data: value }), {
  message: 'Invalid UUID',
});

const actor = {
  userId: uuid,
  role: z.string().nullish(),
};

// catalog reads: the gateway may forward the actor (then the identity seal is checked and the role
// hides exercise files from students/parents); make it required once the gateway always sends it
const optionalActor = {
  userId: uuid.optional(),
  role: z.string().nullish(),
};

// class
export const classCreatePayloadSchema = z.object({ ...actor, data: createClassSchema });
export const classUpdatePayloadSchema = z.object({
  ...actor,
  id: uuid,
  data: updateClassSchema,
});
export const classGetAllPayloadSchema = z.object({
  ...actor,
  query: getClassesQuerySchema.prefault({}),
});
export const classIdPayloadSchema = z.object({ ...actor, id: uuid });
export const classAddStudentsPayloadSchema = z.object({
  ...actor,
  classId: uuid,
  data: addStudentsSchema,
});
export const classRemoveStudentPayloadSchema = z.object({
  ...actor,
  classId: uuid,
  studentId: uuid,
});

// curriculum / chapter / lesson
export const curriculumGenerateCodePayloadSchema = z
  .object({ subject: z.string().max(255).optional() })
  .optional();
export const curriculumCreatePayloadSchema = z.object({
  ...actor,
  createCurriculum: createCurriculumSchema,
});
export const curriculumGetAllPayloadSchema = z.object({
  ...actor,
  query: getCurriculumsQuerySchema.prefault({}),
});
export const curriculumIdPayloadSchema = z.object({ ...actor, id: uuid });
export const curriculumUpdatePayloadSchema = z.object({
  ...actor,
  id: uuid,
  data: updateCurriculumSchema,
});
export const chapterCreatePayloadSchema = z.object({
  ...actor,
  curriculumId: uuid,
  data: createChapterSchema,
});
export const chapterGetAllPayloadSchema = z.object({
  ...optionalActor,
  query: getChaptersQuerySchema,
});
export const chapterIdPayloadSchema = z.object({ ...optionalActor, id: uuid });
export const chapterDeletePayloadSchema = z.object({ ...actor, id: uuid });
export const chapterUpdatePayloadSchema = z.object({
  ...actor,
  id: uuid,
  data: updateChapterSchema,
});
export const lessonCreatePayloadSchema = z.object({
  ...actor,
  curriculumId: uuid,
  chapterId: uuid.nullish(),
  data: createLessonBodySchema,
});
export const lessonGetAllPayloadSchema = z.object({
  ...optionalActor,
  query: getLessonsQuerySchema,
});
export const lessonIdPayloadSchema = z.object({ ...optionalActor, id: uuid });
export const lessonDeletePayloadSchema = z.object({ ...actor, id: uuid });
export const lessonUpdatePayloadSchema = z.object({
  ...actor,
  id: uuid,
  data: updateLessonSchema,
});

// tuition
export const tuitionCreatePayloadSchema = z.object({ ...actor, data: createTuitionSchema });
export const tuitionGetAllPayloadSchema = z.object({
  ...actor,
  query: getTuitionsQuerySchema.prefault({}),
});
export const tuitionGetSummaryPayloadSchema = z.object({
  ...actor,
  classId: uuid.optional(),
});
export const tuitionIdPayloadSchema = z.object({ ...actor, id: uuid });
export const tuitionUpdatePayloadSchema = z.object({
  ...actor,
  id: uuid,
  data: updateTuitionSchema,
});

// schedule
export const scheduleCreatePayloadSchema = z.object({ ...actor, data: createScheduleSchema });
export const scheduleCreateBulkPayloadSchema = z.object({
  ...actor,
  data: createSchedulesSchema,
});
export const scheduleGetAllPayloadSchema = z.object({
  ...actor,
  query: getSchedulesSchema.prefault({}),
});
export const scheduleGetByClassPayloadSchema = z.object({ ...actor, classId: uuid });
export const scheduleIdPayloadSchema = z.object({ ...actor, id: uuid });
export const scheduleUpdatePayloadSchema = z.object({
  ...actor,
  id: uuid,
  data: updateScheduleSchema,
});

// attendance
export const attendanceGetBySessionPayloadSchema = z.object({
  ...actor,
  sessionId: uuid,
});
export const attendanceUpsertPayloadSchema = z.object({
  ...actor,
  data: upsertAttendanceSchema,
});

// api-routes (TS-03): identity is sealed by the gateway; role gates read/write in the service.
export const apiRoutesCatalogPayloadSchema = z
  .object({ userId: uuid.optional(), role: z.string().nullish() })
  .optional();
export const apiRoutesGetResultsPayloadSchema = z.object({ ...actor });
export const apiRoutesSaveResultPayloadSchema = z.object({
  ...actor,
  routeId: z.string().min(1).max(200),
  data: z.object({
    status: z.enum(['todo', 'pass', 'fail', 'blocked', 'skip']),
    doc: z.record(z.string(), z.unknown()),
  }),
});

// session
export const sessionCreatePayloadSchema = z.object({ ...actor, data: createSessionSchema });
export const sessionCreateBulkPayloadSchema = z.object({ ...actor, data: createSessionsSchema });
export const sessionGetAllPayloadSchema = z.object({
  ...actor,
  query: getSessionsSchema.prefault({}),
});
export const sessionGetByClassPayloadSchema = z.object({ ...actor, classId: uuid });
export const sessionIdPayloadSchema = z.object({ ...actor, id: uuid });
export const sessionUpdatePayloadSchema = z.object({
  ...actor,
  id: uuid,
  data: updateSessionSchema,
});

// exercise
export const exerciseCreatePayloadSchema = z.object({ ...actor, data: createExerciseSchema });
export const exerciseGetAllPayloadSchema = z.object({
  ...actor,
  query: getExerciseQuerySchema.prefault({}),
});
export const exerciseIdPayloadSchema = z.object({ ...actor, id: uuid });
export const exerciseSubmitPayloadSchema = z.object({
  ...actor,
  id: uuid,
  data: submitExerciseSchema,
});
export const exerciseGradePayloadSchema = z.object({
  ...actor,
  id: uuid,
  data: gradeExerciseSchema,
});
export const exerciseResubmitPayloadSchema = z.object({
  ...actor,
  id: uuid,
  data: requestResubmitExerciseSchema.prefault({}),
});
export const exerciseFileAccessPayloadSchema = z.object({
  ...actor,
  key: z.string().max(2048),
});

// tutor-settings / dashboard / report / course-progress: identity only, `data` stays with the service
export const actorPayloadSchema = z.looseObject({ ...actor });

// z.object strips unknown keys, so `data` cannot carry e.g. another `tutorId` into the upsert
export const teachingSettingsPayloadSchema = z.object({
  ...actor,
  data: z.object({
    sessionDurationMinutes: z.number().int().min(1).max(1440),
    defaultFee: z.number().min(0).max(999_999_999_999),
    timezone: z.string().max(64),
    workHoursStart: z.string().max(5),
    workHoursEnd: z.string().max(5),
    remindStudents: z.boolean(),
    allowOnlineBooking: z.boolean(),
    autoInvoiceMonthly: z.boolean(),
    breakBetweenSessions: z.boolean(),
  }),
});
export const paymentSettingsPayloadSchema = z.object({
  ...actor,
  data: z.object({
    bankName: z.string().max(100),
    accountHolder: z.string().max(255),
    accountNumber: z.string().max(30),
    branch: z.string().max(255),
    autoPaymentReminder: z.boolean(),
    electronicReceipt: z.boolean(),
  }),
});
