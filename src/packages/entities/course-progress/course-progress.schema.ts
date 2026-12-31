import { z } from 'zod';

const idSchema = z.string().regex(/^[\w.-]{1,64}$/, { message: 'Mã module không hợp lệ' });
const numericKey = z.string().regex(/^\d{1,4}$/, { message: 'Chỉ số câu hỏi không hợp lệ' });
const smallInt = (max: number) => z.number().int().min(0).max(max);
const MAX_MODULES = 200;
const MAX_ITEMS = 200;
/** Cap on question entries across all modules: each new one is a row written in one transaction. */
const MAX_TOTAL_ITEMS = 5000;

const moduleMap = <V extends z.ZodType>(value: V) =>
  z.record(idSchema, value).refine((o) => Object.keys(o).length <= MAX_MODULES, {
    message: 'Quá nhiều module',
  });

const itemMap = <V extends z.ZodType>(value: V) =>
  z.record(numericKey, value).refine((o) => Object.keys(o).length <= MAX_ITEMS, {
    message: 'Quá nhiều câu hỏi',
  });

const questionMap = <V extends z.ZodType>(value: V) =>
  moduleMap(itemMap(value)).refine(
    (o) =>
      Object.values(o).reduce((n: number, m) => n + Object.keys(m as object).length, 0) <=
      MAX_TOTAL_ITEMS,
    { message: 'Quá nhiều câu hỏi' },
  );

/** Snapshot tiến độ gửi từ client. Giới hạn khớp gateway (course-progress.schema.ts). */
export const courseProgressSnapshotSchema = z.object({
  labs: moduleMap(z.array(z.boolean()).max(MAX_ITEMS)),
  quiz: questionMap(smallInt(50)),
  debugs: moduleMap(z.boolean()),
  hist: z
    .array(
      z.object({
        l: idSchema,
        s: smallInt(50),
        n: z.number().int().min(1).max(50),
        t: z.number().int().min(0).max(8.64e15),
      }),
    )
    .max(500),
  wrong: questionMap(smallInt(1_000_000)),
  flag: questionMap(z.boolean()),
  debugModule: moduleMap(idSchema),
});

/** Payload của pattern `courseProgress.sync`: identity đã seal được xoá trước khi tới đây. */
export const courseProgressSyncSchema = z.object({
  userId: z.string().min(1),
  data: courseProgressSnapshotSchema,
});
