import { z } from 'zod';

export const curriculumStatusEnum = z.enum(['COMPLETED', 'UPCOMING']);

export const createCurriculumSchema = z.object({
  subject: z
    .string({ message: 'Title is required' })
    .min(1, 'Title is required')
    .max(255, 'Title too long'),
  code: z
    .string({ message: 'Code curriculum must be string ...' })
    .regex(/^(?:[A-Z]{3}-\d{3}|[A-Z0-9]{6})$/, {
      message: 'Curriculum code must be like MAT-463 (3 letters, 3 digits) or 6 characters',
    }),
  grade: z.union([z.string(), z.number()]).transform((value) => Number(value)),
  courseTime: z
    .string({ message: 'Course time must be string ...' })
    .regex(/^\d{4}-\d{4}$/, { message: 'Năm học phải có dạng 2026-2027' }),
  description: z.string().optional(),
  // grade_id is nullable in the DB (prisma `gradesId String?`); gateway sends it optional too.
  gradesId: z.string().uuid('Invalid grade ID').optional(),
});

export const updateCurriculumSchema = createCurriculumSchema.partial();

export const getCurriculumsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(10),
  search: z.string().trim().min(1).optional(),
});

export const lessonFileSchema = z.object({
  name: z.string().min(1, 'File name is required').max(255),
  url: z
    .string()
    .url('Invalid URL')
    .max(2048)
    .refine((v) => /^https?:\/\//i.test(v), 'URL must be http or https'),
  key: z.string().min(1, 'File key is required').max(512),
});

const MAX_LESSON_FILES = 50;

export const createChapterSchema = z.object({
  title: z
    .string({ message: 'Title is required' })
    .min(1, 'Title is required')
    .max(255, 'Title too long'),
  description: z.string().optional(),
  order: z.coerce.number().int().default(0).optional(),
});

// `order` is redeclared without a default: `.partial()` keeps `.default(0)` and would reset the
// ordering on every update that doesn't send it.
export const updateChapterSchema = createChapterSchema
  .partial()
  .extend({ order: z.coerce.number().int().optional() });

export const createLessonSchema = z.object({
  title: z
    .string({ message: 'Title is required' })
    .min(1, 'Title is required')
    .max(255, 'Title too long'),
  description: z.string().optional(),
  curriculumId: z.string().uuid('Invalid curriculum ID'),
  chapterId: z.string().uuid('Invalid chapter ID').optional().nullable(),
  theoryUrls: z.array(lessonFileSchema).max(MAX_LESSON_FILES).optional(),
  exerciseUrls: z.array(lessonFileSchema).max(MAX_LESSON_FILES).optional(),
  order: z.coerce.number().int().default(0).optional(),
});

export const updateLessonSchema = createLessonSchema
  .partial()
  .extend({ order: z.coerce.number().int().optional() });

export const createLessonBodySchema = createLessonSchema.omit({
  curriculumId: true,
  chapterId: true,
});

export const getChaptersQuerySchema = z.object({
  curriculumId: z.string().uuid('Invalid curriculum ID'),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(10),
});

export const getLessonsQuerySchema = z.object({
  curriculumId: z.string().uuid('Invalid curriculum ID'),
  chapterId: z.string().uuid('Invalid chapter ID').optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(10),
});

export const assignmentStatusEnum = z.enum(['COMPLETED', 'OVERDUE', 'IN_PROGRESS']);

export const createAssignmentSchema = z.object({
  classId: z.string().uuid('Invalid class ID'),
  curriculumId: z.string().uuid().optional().nullable(),
  lesson: z.coerce.number().int().min(1, 'Lesson number is required'),
  name: z
    .string({ message: 'Name is required' })
    .min(1, 'Name is required')
    .max(255, 'Name too long'),
  description: z.string().optional(),
  requirement: z.string().optional(),
  status: assignmentStatusEnum.default('IN_PROGRESS').optional(),
  score: z.coerce.number().min(0).max(10).optional().nullable(),
  comment: z.string().optional(),
  isHidden: z.boolean().default(false).optional(),
});

export const updateAssignmentSchema = createAssignmentSchema
  .partial()
  .omit({ classId: true, lesson: true });

export const getAssignmentsQuerySchema = z.object({
  classId: z.string().uuid('Invalid class ID'),
  lesson: z.coerce.number().int().optional(),
  status: assignmentStatusEnum.optional(),
});

export const removeLessonFileSchema = z
  .object({
    url: z
      .string()
      .url('Invalid URL')
      .refine((v) => /^https?:\/\//i.test(v), 'URL must be http or https')
      .optional(),
    key: z.string().min(1, 'File key is required').optional(),
  })
  .refine((data) => data.url || data.key, {
    message: 'Either url or key is required',
  });
