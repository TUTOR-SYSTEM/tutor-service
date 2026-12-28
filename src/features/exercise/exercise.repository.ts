import { Injectable } from '@nestjs/common';
import { Exercise, ExerciseStatus, Prisma } from '@prisma/client';
import { PrismaService, isRecordNotFound } from '../../database/prisma.service';
import { queryCanAccessFile } from '../../database/file-access.service';
import type {
  CreateExerciseDto,
  ExerciseDetailDto,
  getExerciseDto,
} from '@packages/entities/exercise';
import { buildPagination, isAdminRole } from '@packages/helpers';

type ExerciseUpdate = Partial<{
  issueUrls: Prisma.InputJsonValue;
  exerciseUrls: Prisma.InputJsonValue;
  answerKeyUrls: Prisma.InputJsonValue;
  status: ExerciseStatus;
  score: string | null;
  comment: string | null;
  gradedAt: Date | null;
  submittedLate: boolean;
}>;

@Injectable()
export class ExerciseRepository {
  constructor(private readonly prisma: PrismaService) {}

  // numeric columns are Prisma Decimals — expose score as a number for the API
  private map(row: Exercise): ExerciseDetailDto {
    return {
      id: row.id,
      lessonId: row.lessonId,
      sessionId: row.sessionId,
      tutorId: row.tutorId,
      studentId: row.studentId,
      issueUrls: (row.issueUrls ?? []) as ExerciseDetailDto['issueUrls'],
      exerciseUrls: (row.exerciseUrls ?? []) as ExerciseDetailDto['exerciseUrls'],
      answerKeyUrls: (row.answerKeyUrls ?? []) as ExerciseDetailDto['answerKeyUrls'],
      status: row.status,
      submittedLate: row.submittedLate,
      score: row.score !== null ? Number(row.score) : null,
      comment: row.comment,
      gradedAt: row.gradedAt ? row.gradedAt.toISOString() : null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  async create({
    data,
  }: {
    data: CreateExerciseDto & { submittedLate?: boolean };
  }): Promise<ExerciseDetailDto> {
    const row = await this.prisma.exercise.create({
      data: {
        tutorId: data.tutorId,
        studentId: data.studentId,
        sessionId: data.sessionId ?? null,
        lessonId: data.lessonId ?? null,
        issueUrls: data.issueUrls ?? [],
        exerciseUrls: data.exerciseUrls ?? [],
        status: data.status ?? 'SUBMITTED',
        submittedLate: data.submittedLate ?? false,
      },
    });
    return this.map(row);
  }

  /** Exercise deadline of a session, or null when the session has none. */
  async getSessionDueAt(sessionId: string): Promise<Date | null> {
    const row = await this.prisma.classSession.findUnique({
      where: { id: sessionId },
      select: { exerciseDueAt: true },
    });
    return row?.exerciseDueAt ?? null;
  }

  // the existing submission of a student for a given session (one submission per session)
  async findByStudentSession({
    studentId,
    sessionId,
  }: {
    studentId: string;
    sessionId: string;
  }): Promise<ExerciseDetailDto | null> {
    const row = await this.prisma.exercise.findFirst({ where: { studentId, sessionId } });
    return row ? this.map(row) : null;
  }

  async findById({ id }: { id: string }): Promise<ExerciseDetailDto | null> {
    const row = await this.prisma.exercise.findUnique({ where: { id } });
    return row ? this.map(row) : null;
  }

  /** Quyền tải file theo key: xem `queryCanAccessFile` (dùng chung với kiểm tra khi ghi key). */
  async canAccessFile({
    key,
    userId,
    role,
  }: {
    key: string;
    userId: string;
    role?: string | null;
  }) {
    return queryCanAccessFile(this.prisma, { key, userId, role });
  }

  /** True when `tutorId` teaches (owns) at least one class the student is enrolled in. */
  async isTutorOfStudentClass({ tutorId, studentId }: { tutorId: string; studentId: string }) {
    const count = await this.prisma.classStudent.count({
      where: { studentId, class: { tutorId } },
    });
    return count > 0;
  }

  /** True when `parentId` is the PARENT of `studentId` (student.parentId). */
  async isParentOfStudent({ parentId, studentId }: { parentId: string; studentId: string }) {
    const count = await this.prisma.user.count({ where: { id: studentId, parentId } });
    return count > 0;
  }

  // list exercises the acting user can reach (as the tutor or the student on the row),
  // narrowed by the optional query filters.
  async findAll({
    userId,
    role,
    query,
  }: {
    userId: string;
    role?: string | null;
    query: getExerciseDto;
  }) {
    const { page, limit, sessionId, studentId, classId, tutorId } = query;

    // ADMIN xem được mọi bài (chỉ đọc); các vai trò khác chỉ thấy bài liên quan tới mình.
    // tutor (owner), the student on the row, or the PARENT of that student (student.parentId)
    const conditions: Prisma.ExerciseWhereInput[] = isAdminRole(role)
      ? []
      : [
          {
            OR: [{ tutorId: userId }, { studentId: userId }, { student: { parentId: userId } }],
          },
        ];
    if (sessionId) conditions.push({ sessionId });
    if (studentId) conditions.push({ studentId });
    if (tutorId) conditions.push({ tutorId });
    if (classId) conditions.push({ session: { classId } });
    const where: Prisma.ExerciseWhereInput = { AND: conditions };

    // enrich each row with the session, its class, and the student — the grades dashboard
    // renders these relations, while the flat fields keep the detail/submit UIs working.
    const [total, rows] = await Promise.all([
      this.prisma.exercise.count({ where }),
      this.prisma.exercise.findMany({
        where,
        include: {
          session: {
            select: {
              id: true,
              sessionNumber: true,
              classId: true,
              class: { select: { id: true, name: true, code: true } },
            },
          },
          student: {
            select: { id: true, firstName: true, lastName: true, userCode: true, avatar: true },
          },
        },
        orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
        take: limit,
        skip: (page - 1) * limit,
      }),
    ]);

    return {
      data: rows.map(({ session, student, ...row }) => ({
        ...this.map(row),
        session: session
          ? { id: session.id, sessionNumber: session.sessionNumber, classId: session.classId }
          : null,
        class: session?.class ?? null,
        student,
      })),
      pagination: buildPagination(total, page, limit),
    };
  }

  // `notStatus` makes the write conditional (e.g. never overwrite a GRADED row): the check and
  // the write are one statement, so a concurrent grade cannot be clobbered by a resubmit.
  async update({
    id,
    data,
    notStatus,
    onlyStatus,
  }: {
    id: string;
    data: ExerciseUpdate;
    notStatus?: ExerciseStatus;
    onlyStatus?: ExerciseStatus;
  }): Promise<ExerciseDetailDto | null> {
    try {
      const row = await this.prisma.exercise.update({
        where: {
          id,
          ...(notStatus ? { status: { not: notStatus } } : {}),
          ...(onlyStatus ? { status: onlyStatus } : {}),
        },
        data,
      });
      return this.map(row);
    } catch (error) {
      if (isRecordNotFound(error)) return null;
      throw error;
    }
  }
}
