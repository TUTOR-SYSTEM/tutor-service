import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService, isRecordNotFound } from '../../database/prisma.service';
import { CreateClassDto, GetClassesQueryDto, UpdateClassDto } from '@packages/entities/class';
import { buildListWhereClause, buildPagination, findIdsByUnaccentSearch } from '@packages/helpers';
import { toDate } from '@packages/helpers/date.helper';
import { advisoryLock } from '../../database/advisory-lock';

const ENROLLED_STUDENT_SELECT = {
  id: true,
  firstName: true,
  lastName: true,
  email: true,
  phone: true,
  avatar: true,
  userCode: true,
  gender: true,
  school: true,
} satisfies Prisma.UserSelect;

type EnrollmentWithStudent = Prisma.ClassStudentGetPayload<{
  select: { createdAt: true; student: { select: typeof ENROLLED_STUDENT_SELECT } };
}> & { classId?: string };

const flattenEnrollment = ({ student, createdAt, ...rest }: EnrollmentWithStudent) => ({
  ...rest,
  ...student,
  enrolledAt: createdAt,
});

@Injectable()
export class ClassRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Keep the class chat in step with the roster: enrolled students join it, removed students
   * leave it. Other members (e.g. a parent the tutor added) are left alone.
   */
  private async syncClassConversation(
    tx: Prisma.TransactionClient,
    classId: string,
    { add, remove }: { add: string[]; remove: string[] },
  ) {
    if (add.length === 0 && remove.length === 0) return;
    const conv = await tx.conversation.findFirst({
      where: { classId, type: 'CLASS' },
      select: { id: true },
    });
    if (!conv) return;
    if (remove.length > 0) {
      await tx.conversationParticipant.deleteMany({
        where: { conversationId: conv.id, userId: { in: remove } },
      });
    }
    if (add.length > 0) {
      await tx.conversationParticipant.createMany({
        data: add.map((userId) => ({ conversationId: conv.id, userId })),
        skipDuplicates: true,
      });
    }
  }

  /**
   * Reassigning a class moves grading and homework authority with it: open sessions and ungraded
   * work go to the new tutor, and the old one leaves the class chat. Finished records stay.
   */
  private async handOverClass(
    tx: Prisma.TransactionClient,
    classId: string,
    from: string,
    to: string,
  ) {
    await tx.classSession.updateMany({
      where: { classId, status: { not: 'COMPLETED' } },
      data: { tutorId: to },
    });
    const roster = await tx.classStudent.findMany({
      where: { classId },
      select: { studentId: true },
    });
    await tx.exercise.updateMany({
      where: {
        tutorId: from,
        status: { not: 'GRADED' },
        OR: [
          { session: { classId } },
          { sessionId: null, studentId: { in: roster.map((r) => r.studentId) } },
        ],
      },
      data: { tutorId: to },
    });
    await this.syncClassConversation(tx, classId, { add: [to], remove: [from] });
  }

  async getClassByField({ field, value }: { field: string; value: string }) {
    const fields = ['id', 'name', 'code'];
    if (!fields.includes(field)) return null;
    return this.prisma.class.findFirst({ where: { [field]: value ?? '' } });
  }

  /** Returns null when the name is taken. The lock makes check + insert atomic per name. */
  async create({ data }: { data: CreateClassDto }) {
    return this.prisma.$transaction(async (tx) => {
      await advisoryLock(tx, `class-name:${data.name}`);
      if (await tx.class.findFirst({ where: { name: data.name }, select: { id: true } }))
        return null;
      return tx.class.create({
        data: {
          name: data.name,
          code: data.code,
          subject: data.subject,
          tuition: data.tuition?.toString(),
          description: data.description,
          status: data.status,
          format: data.format,
          startTime: toDate(data.startTime),
          endTime: toDate(data.endTime),
          location: data.location,
          curriculumId: data.curriculumId,
          tutorId: data.tutorId,
          maxStudents: data.maxStudents ?? 10,
        },
      });
    });
  }

  /** Các trường cập nhật được. `undefined` = giữ nguyên; `null` = xoá giá trị (field nullable). */
  private buildUpdateData(data: Omit<UpdateClassDto, 'studentIds'>) {
    return {
      name: data.name,
      code: data.code,
      subject: data.subject,
      tuition: data.tuition?.toString(),
      description: data.description,
      status: data.status,
      format: data.format,
      startTime: toDate(data.startTime),
      endTime: toDate(data.endTime),
      location: data.location,
      curriculumId: data.curriculumId,
      tutorId: data.tutorId,
      maxStudents: data.maxStudents,
    };
  }

  async update({ id, data }: { id: string; data: Omit<UpdateClassDto, 'studentIds'> }) {
    try {
      return await this.prisma.class.update({ where: { id }, data: this.buildUpdateData(data) });
    } catch (error) {
      if (isRecordNotFound(error)) return null;
      throw error;
    }
  }

  /**
   * Cập nhật lớp và (nếu có `studentIds`) đồng bộ roster trong CÙNG một transaction:
   * lỗi ở bước nào cũng rollback cả hai. `studentIds` là danh sách đầy đủ sau cập nhật;
   * `[]` xoá toàn bộ học sinh (`notIn: []` khớp mọi dòng).
   */
  async updateWithRoster({
    id,
    data,
    studentIds,
    maxStudents,
  }: {
    id: string;
    data: Omit<UpdateClassDto, 'studentIds'>;
    studentIds?: string[];
    maxStudents: number;
  }) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        // same row lock as addStudents, so a concurrent add cannot slip past the capacity check
        await tx.$queryRaw`SELECT id FROM classes WHERE id = ${id}::uuid FOR UPDATE`;
        const rosterSize = studentIds
          ? studentIds.length
          : await tx.classStudent.count({ where: { classId: id } });
        if (rosterSize > maxStudents) return 'full' as const;
        const previous = data.tutorId
          ? await tx.class.findUnique({ where: { id }, select: { tutorId: true } })
          : null;
        const updated = await tx.class.update({ where: { id }, data: this.buildUpdateData(data) });
        if (studentIds) {
          const before = await tx.classStudent.findMany({
            where: { classId: id },
            select: { studentId: true },
          });
          await tx.classStudent.deleteMany({
            where: { classId: id, studentId: { notIn: studentIds } },
          });
          await tx.classStudent.createMany({
            data: studentIds.map((studentId) => ({ classId: id, studentId })),
            skipDuplicates: true,
          });
          const kept = new Set(studentIds);
          await this.syncClassConversation(tx, id, {
            add: studentIds,
            remove: before.map((r) => r.studentId).filter((sid) => !kept.has(sid)),
          });
        }
        if (data.tutorId && previous && previous.tutorId !== data.tutorId) {
          await this.handOverClass(tx, id, previous.tutorId, data.tutorId);
        }
        return updated;
      });
    } catch (error) {
      if (isRecordNotFound(error)) return null;
      throw error;
    }
  }

  /**
   * Quy tắc: gia sư quản lý học sinh = gia sư của lớp học sinh tham gia.
   * Trả về id học sinh (trong `studentIds`) đang thuộc một lớp khác có gia sư ≠ `tutorId`.
   */
  async findStudentIdsWithOtherTutor({
    studentIds,
    tutorId,
    excludeClassId,
  }: {
    studentIds: string[];
    tutorId: string;
    excludeClassId?: string;
  }): Promise<string[]> {
    if (studentIds.length === 0) return [];
    const rows = await this.prisma.classStudent.findMany({
      where: {
        studentId: { in: studentIds },
        ...(excludeClassId ? { classId: { not: excludeClassId } } : {}),
        class: { tutorId: { not: tutorId } },
      },
      select: { studentId: true },
      distinct: ['studentId'],
    });
    return rows.map((row) => row.studentId);
  }

  /** Thông tin công khai của gia sư (không lộ email/SĐT) — học sinh/phụ huynh xem được. */
  async getPublicTutor({ tutorId }: { tutorId: string }) {
    return this.prisma.user.findUnique({
      where: { id: tutorId },
      select: { id: true, firstName: true, lastName: true, avatar: true },
    });
  }

  /** Id học sinh đang thuộc lớp (không kèm thông tin cá nhân). */

  async getRosterStudentIds({ classId }: { classId: string }) {
    const rows = await this.prisma.classStudent.findMany({
      where: { classId },
      select: { studentId: true },
    });
    return rows.map((row) => row.studentId);
  }

  async getClasses({
    userId,
    role,
    query,
  }: {
    userId: string;
    role?: string;
    query: GetClassesQueryDto;
  }) {
    const { page = 1, limit = 10, search, status, subject, studentsId, tutorId } = query;

    // Tìm không dấu, không phân biệt hoa thường (xem findIdsByUnaccentSearch).
    const matchIds = search?.trim()
      ? await findIdsByUnaccentSearch(this.prisma, {
          table: 'classes',
          columns: ['name', 'code', 'subject'],
          search,
        })
      : undefined;
    const searchWhere = buildListWhereClause({
      filters: { status, subject },
    });

    let scopeWhere: Prisma.ClassWhereInput;
    if (role === 'STUDENT') {
      scopeWhere = { students: { some: { studentId: userId } } };
    } else if (role === 'PARENT') {
      scopeWhere = { students: { some: { student: { parentId: userId } } } };
    } else if (role === 'ADMIN') {
      // ADMIN: mọi lớp, hoặc chỉ lớp của gia sư được chọn.
      scopeWhere = tutorId ? { tutorId } : {};
    } else {
      scopeWhere = { tutorId: userId };
    }

    const conditions: Prisma.ClassWhereInput[] = [scopeWhere];
    if (searchWhere) conditions.push(searchWhere);
    if (matchIds) conditions.push({ id: { in: matchIds } });
    if (studentsId) conditions.push({ students: { some: { studentId: studentsId } } });
    const where: Prisma.ClassWhereInput = { AND: conditions };

    const pageNumber = Number(page);
    const limitNumber = Number(limit);

    const [total, classesRow] = await Promise.all([
      this.prisma.class.count({ where }),
      this.prisma.class.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        take: limitNumber,
        skip: (pageNumber - 1) * limitNumber,
      }),
    ]);

    const classIds = classesRow.map((c) => c.id);
    const [studentsRows, schedulesRows] =
      classIds.length > 0
        ? await Promise.all([
            this.prisma.classStudent.findMany({
              where: { classId: { in: classIds } },
              select: {
                classId: true,
                createdAt: true,
                student: { select: ENROLLED_STUDENT_SELECT },
              },
              orderBy: { createdAt: 'asc' },
            }),
            this.prisma.schedule.findMany({
              where: { classId: { in: classIds } },
              orderBy: { dayOfWeek: 'asc' },
            }),
          ])
        : [[], []];

    const studentsByClass = new Map<string, ReturnType<typeof flattenEnrollment>[]>();
    for (const row of studentsRows) {
      const list = studentsByClass.get(row.classId) ?? [];
      list.push(flattenEnrollment(row));
      studentsByClass.set(row.classId, list);
    }

    const schedulesByClass = new Map<string, (typeof schedulesRows)[number][]>();
    for (const schedule of schedulesRows) {
      const list = schedulesByClass.get(schedule.classId) ?? [];
      list.push(schedule);
      schedulesByClass.set(schedule.classId, list);
    }

    return {
      classes: classesRow.map((classData) => ({
        ...classData,
        students: studentsByClass.get(classData.id) ?? [],
        schedules: schedulesByClass.get(classData.id) ?? [],
      })),
      pagination: buildPagination(total, pageNumber, limitNumber),
    };
  }

  // enroll one or many students into a class; duplicates (already enrolled) are skipped
  // via the (class_id, student_id) unique index and simply not returned.
  /** Thêm học sinh vào lớp và gán gia sư lớp cho họ, trong cùng một transaction. */
  /** Removes one student's enrollment in a class; returns how many rows were deleted (0 or 1). */
  async removeStudent({ classId, studentId }: { classId: string; studentId: string }) {
    return this.prisma.$transaction(async (tx) => {
      const { count } = await tx.classStudent.deleteMany({ where: { classId, studentId } });
      if (count > 0)
        await this.syncClassConversation(tx, classId, { add: [], remove: [studentId] });
      return count;
    });
  }

  // enroll one or many students; duplicates (already enrolled) are skipped via the (class_id, student_id)
  // unique index and not returned. The tutor/parent link is set by user-service (see UserLinkClient).
  // Capacity is re-checked under a row lock on the class, so two concurrent adds cannot both pass
  // the service's pre-check and overfill it. Returns null when the class would exceed `maxStudents`.
  async addStudents({
    classId,
    studentIds,
    maxStudents,
  }: {
    classId: string;
    studentIds: string[];
    maxStudents: number;
  }) {
    if (studentIds.length === 0) return [];
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM classes WHERE id = ${classId}::uuid FOR UPDATE`;
      const roster = await tx.classStudent.findMany({
        where: { classId },
        select: { studentId: true },
      });
      const enrolled = new Set(roster.map((r) => r.studentId));
      const newcomers = studentIds.filter((sid) => !enrolled.has(sid));
      if (enrolled.size + newcomers.length > maxStudents) return null;
      const inserted = await tx.classStudent.createManyAndReturn({
        data: studentIds.map((studentId) => ({ classId, studentId })),
        skipDuplicates: true,
      });
      await this.syncClassConversation(tx, classId, {
        add: inserted.map((row) => row.studentId),
        remove: [],
      });
      return inserted;
    });
  }

  //todo : get detail class by id (with enrolled students) ...
  async getClass({ id }: { id: string }) {
    const classData = await this.prisma.class.findUnique({ where: { id } });
    if (!classData) return null;

    const enrollments = await this.prisma.classStudent.findMany({
      where: { classId: id },
      select: { createdAt: true, student: { select: ENROLLED_STUDENT_SELECT } },
      orderBy: { createdAt: 'asc' },
    });

    return { ...classData, students: enrollments.map(flattenEnrollment) };
  }

  /** True when any student is still enrolled in the class. */
  async hasStudents({ classId }: { classId: string }) {
    const row = await this.prisma.classStudent.findFirst({
      where: { classId },
      select: { id: true },
    });
    return !!row;
  }

  /** True when any tuition record (any status) still references the class. */
  async hasTuitionHistory({ classId }: { classId: string }) {
    const row = await this.prisma.tuition.findFirst({ where: { classId }, select: { id: true } });
    return !!row;
  }

  async hasCompletedSessions({ classId }: { classId: string }) {
    const row = await this.prisma.classSession.findFirst({
      where: { classId, status: 'COMPLETED' },
      select: { id: true },
    });
    return !!row;
  }

  async delClass({ id }: { id: string }) {
    const { count } = await this.prisma.class.deleteMany({ where: { id } });
    return count > 0;
  }

  // list every lesson of a curriculum, joined with its chapter title, ordered for display.
  // Each lesson carries its theoryUrls / exerciseUrls — the service derives the two material lists.
  async getMaterials({ curriculumId }: { curriculumId: string }) {
    const lessons = await this.prisma.lesson.findMany({
      where: { curriculumId },
      select: {
        id: true,
        title: true,
        description: true,
        order: true,
        chapterId: true,
        chapter: { select: { title: true } },
        theoryUrls: true,
        exerciseUrls: true,
        createdAt: true,
      },
      orderBy: [{ order: 'asc' }, { createdAt: 'asc' }],
    });
    return lessons.map(({ chapter, theoryUrls, exerciseUrls, ...lesson }) => ({
      ...lesson,
      theoryUrls: theoryUrls as Prisma.JsonArray | null,
      exerciseUrls: exerciseUrls as Prisma.JsonArray | null,
      chapterTitle: chapter?.title ?? null,
    }));
  }

  /** Buổi học có gắn bài học của lớp: bài nào, trạng thái nào, và file tutor đã gắn vào buổi đó. */
  async getSessionFileGrants({ classId }: { classId: string }) {
    return this.prisma.classSession.findMany({
      where: { classId, lessonId: { not: null } },
      select: { lessonId: true, status: true, theoryUrls: true, exerciseUrls: true },
    });
  }

  async isEnrolled({ userId, classId }: { userId: string; classId: string }) {
    const row = await this.prisma.classStudent.findFirst({
      where: { classId, studentId: userId },
      select: { id: true },
    });
    return !!row;
  }

  // a parent can reach a class when one of their children (users.parentId = userId) is enrolled
  async isParentOfEnrolled({ userId, classId }: { userId: string; classId: string }) {
    const row = await this.prisma.classStudent.findFirst({
      where: { classId, student: { parentId: userId } },
      select: { id: true },
    });
    return !!row;
  }

  async getSchedulesByClass({ classId }: { classId: string }) {
    return this.prisma.schedule.findMany({ where: { classId }, orderBy: { dayOfWeek: 'asc' } });
  }

  // the session to surface on the "watch" overview: the one currently ongoing, else the
  // soonest upcoming one, else (nothing left to look forward to) the most recently past one.
  async getRecentSessionByClass({ classId }: { classId: string }) {
    const now = new Date();

    const ongoing = await this.prisma.classSession.findFirst({
      where: { classId, status: 'ONGOING' },
      orderBy: { startAt: 'asc' },
    });
    if (ongoing) return ongoing;

    const upcoming = await this.prisma.classSession.findFirst({
      where: { classId, startAt: { gte: now }, status: { in: ['SCHEDULED', 'POSTPONED'] } },
      orderBy: { startAt: 'asc' },
    });
    if (upcoming) return upcoming;

    return this.prisma.classSession.findFirst({
      where: { classId, startAt: { lt: now } },
      orderBy: { startAt: 'desc' },
    });
  }

  async getAllStudent({ id }: { id: string }) {
    const rows = await this.prisma.classStudent.findMany({
      where: { classId: id },
      select: {
        student: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            avatar: true,
            phone: true,
            role: true,
            userCode: true,
            parent: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true,
                avatar: true,
                phone: true,
                relationship: true,
              },
            },
          },
        },
      },
    });
    return rows.map((row) => row.student);
  }
}
