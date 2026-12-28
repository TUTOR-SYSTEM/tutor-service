import { z } from 'zod';
import { nonNullDate } from '../date.schema';

export const classSessionStatusEnum = z.enum([
  'SCHEDULED',
  'ONGOING',
  'COMPLETED',
  'CANCELLED',
  'POSTPONED',
]);

const sessionResourceSchema = z.object({
  name: z.string().min(1, 'Name is required').max(255),
  url: z
    .string()
    .url('Invalid URL')
    .max(2048)
    .refine((v) => /^https?:\/\//i.test(v), 'URL must be http or https'),
  key: z.string().min(1, 'Key is required').max(512),
});

const MAX_FILES = 50;

const sessionAgendaItemSchema = z.object({
  time: z.string().min(1, 'Time is required'),
  title: z.string().min(1, 'Title is required'),
  description: z.string().optional(),
});

export const createSessionSchema = z.object({
  classId: z.string().uuid('Invalid class ID'),
  lessonId: z.string().uuid('Invalid lesson ID').optional().nullable(),
  tutorId: z.string().uuid('Invalid tutor ID').optional().nullable(),
  title: z.string().max(255, 'Title too long').optional(),
  description: z.string().optional(),
  sessionNumber: z.coerce.number().int().min(1, 'Session number must be >= 1'),
  theoryUrls: z.array(sessionResourceSchema).max(MAX_FILES).default([]),
  exerciseUrls: z.array(sessionResourceSchema).max(MAX_FILES).default([]),
  startAt: nonNullDate('Start time must be a valid date'),
  endAt: nonNullDate('End time must be a valid date'),
  location: z.string().optional(),
  status: classSessionStatusEnum.default('SCHEDULED').optional(),
  note: z.string().optional(),
  actualStartAt: z.coerce.date().optional().nullable(),
  actualEndAt: z.coerce.date().optional().nullable(),
  objectives: z.array(z.string().min(1)).default([]),
  agenda: z.array(sessionAgendaItemSchema).default([]),
  exerciseDueAt: z.coerce.date().optional().nullable(),
});

export const createSessionsSchema = z.object({
  classId: z.string().uuid('Invalid class ID'),
  sessions: z
    .array(createSessionSchema.omit({ classId: true }))
    .min(1, 'At least 1 session is required')
    .max(50, 'At most 50 sessions allowed'),
});

export const getSessionsSchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(10),
  search: z.string().optional(),
  status: classSessionStatusEnum.optional(),
  classId: z.string().uuid('Invalid class ID').optional(),
  startDate: z.coerce.date().optional(),
  endDate: z.coerce.date().optional(),
});

/**
 * Update schema defined explicitly (not `.partial()` on the create schema): with
 * `.partial()`, Zod would still fill absent fields with their defaults
 * (theoryUrls/exerciseUrls -> [], status -> 'SCHEDULED'), which the repository then
 * writes, silently wiping existing materials/status on a partial update.
 */
export const updateSessionSchema = z.object({
  lessonId: z.string().uuid('Invalid lesson ID').optional().nullable(),
  tutorId: z.string().uuid('Invalid tutor ID').optional().nullable(),
  title: z.string().max(255, 'Title too long').optional(),
  description: z.string().optional(),
  sessionNumber: z.coerce.number().int().min(1, 'Session number must be >= 1').optional(),
  theoryUrls: z.array(sessionResourceSchema).max(MAX_FILES).optional(),
  exerciseUrls: z.array(sessionResourceSchema).max(MAX_FILES).optional(),
  startAt: nonNullDate().optional(),
  endAt: nonNullDate().optional(),
  location: z.string().optional(),
  status: classSessionStatusEnum.optional(),
  note: z.string().optional(),
  actualStartAt: z.coerce.date().optional().nullable(),
  actualEndAt: z.coerce.date().optional().nullable(),
  objectives: z.array(z.string().min(1)).optional(),
  agenda: z.array(sessionAgendaItemSchema).optional(),
  exerciseDueAt: z.coerce.date().optional().nullable(),
});
