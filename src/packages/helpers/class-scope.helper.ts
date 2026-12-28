import type { Prisma } from '@prisma/client';

/** Classes whose sessions/schedules the user may list; same audience as the detail reads. */
export function classScopeFor(userId: string, role?: string | null): Prisma.ClassWhereInput {
  if (role === 'ADMIN') return {};
  if (role === 'PARENT') return { students: { some: { student: { parentId: userId } } } };
  return { OR: [{ tutorId: userId }, { students: { some: { studentId: userId } } }] };
}
