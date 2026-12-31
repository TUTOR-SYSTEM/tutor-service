import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ClassRepository } from './class.repository';

type ClassDetail = NonNullable<Awaited<ReturnType<ClassRepository['getClass']>>>;
type RosterRow = Awaited<ReturnType<ClassRepository['getAllStudent']>>[number];
import {
  AddStudentsDto,
  CreateClassDto,
  GetClassesQueryDto,
  UpdateClassDto,
} from '@packages/entities/class';
import { canActOnOwned, checkUuidValid, generateCode, isAdminRole } from '@packages/helpers';
import { UserService } from '../user/user.service';
import {
  NOTIFICATION_SYSTEM_ROLE,
  NotificationNotifier,
} from '../notification/notification.notifier';
import { UserLinkClient } from './user-link.client';
import { ERROR_MESSAGES } from 'src/data/constants';

/** Sĩ số mặc định của lớp nhóm (lớp 1 kèm 1 là 1). */
const DEFAULT_MAX_STUDENTS = 10;

@Injectable()
export class ClassService {
  private readonly logger = new Logger(ClassService.name);
  constructor(
    private readonly repo: ClassRepository,
    private readonly user: UserService,
    private readonly notifier: NotificationNotifier,
    private readonly userLink: UserLinkClient,
  ) {}

  async generateNewCodeService(): Promise<string> {
    const MAX_RETRIES = 5;
    let attempts = 0;
    let newCode = generateCode();

    while (await this.repo.getClassByField({ field: 'code', value: newCode })) {
      attempts++;
      if (attempts >= MAX_RETRIES) {
        throw new ConflictException(ERROR_MESSAGES.UNABLE_TO_GENERATE_UNIQUE_CODE);
      }
      newCode = generateCode();
    }

    return newCode;
  }

  // one query for the whole id list (was one query per id); same errors, same order
  /**
   * Every id must be a STUDENT. A tutor may only enroll students they manage: a foreign or
   * unmanaged student gets the same NotFound as a missing one, so ids can't be probed.
   */
  private async assertAllStudents(ids: string[], actor: { userId: string; role?: string | null }) {
    const rows = await this.user.getUserRolesByIds(ids);
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const id of ids) {
      const row = byId.get(id);
      if (!row) throw new BadRequestException(`${ERROR_MESSAGES.STUDENT_NOT_FOUND}: ${id}`);
      if (row.role !== 'STUDENT')
        throw new BadRequestException(`${ERROR_MESSAGES.USER_NOT_A_STUDENT}: ${id}`);
      // S16: a tutor only adds students already managed by them. An unassigned student (e.g. a
      // self-registered account) is never claimed by a tutor; an ADMIN assigns it first.
      if (!isAdminRole(actor.role) && row.tutorId !== actor.userId)
        throw new NotFoundException(`${ERROR_MESSAGES.STUDENT_NOT_FOUND}: ${id}`);
    }
  }

  // unique violation: Prisma P2002 (raw driver errors may still carry SQLSTATE 23505)
  private isUniqueViolation(err: unknown): boolean {
    const e = err as { code?: string; cause?: { code?: string } };
    return ['P2002', '23505'].includes(e?.code ?? '') || e?.cause?.code === '23505';
  }

  async createClassService({
    userId,
    data,
  }: {
    userId: string;
    role?: string | null;
    data: CreateClassDto;
  }) {
    const { name, code, tutorId } = data;
    if (!userId || (userId && !checkUuidValid({ data: userId }))) {
      throw new BadRequestException(ERROR_MESSAGES.USER_ID_MUST_BE_UUID);
    }
    const acting = await this.user.getUserRoleById(userId);
    if (!acting) throw new BadRequestException(ERROR_MESSAGES.USER_NOT_FOUND);
    // Only tutors/admins may create classes; every later ownership check is `tutorId === userId`
    // (ADMIN bypasses it via canActOnOwned),
    // so letting any role pick itself as tutor would hand out owner powers (roster, tuition...).
    if (acting.role !== 'TUTOR' && acting.role !== 'ADMIN') {
      throw new ForbiddenException(ERROR_MESSAGES.PERMISSION_DENIED);
    }
    if (!tutorId || !checkUuidValid({ data: tutorId })) {
      throw new BadRequestException(ERROR_MESSAGES.TUTOR_ID_MUST_BE_UUID);
    }
    // A tutor can only create a class for themselves; assigning another tutor is admin-only.
    if (acting.role !== 'ADMIN' && tutorId !== userId) {
      throw new ForbiddenException(ERROR_MESSAGES.PERMISSION_DENIED);
    }
    const [nameExists, codeExists, tutorRow] = await Promise.all([
      this.repo.getClassByField({ field: 'name', value: name }),
      this.repo.getClassByField({ field: 'code', value: code }),
      tutorId === userId ? Promise.resolve(acting) : this.user.getUserRoleById(tutorId),
    ]);
    if (nameExists) throw new BadRequestException(ERROR_MESSAGES.CLASS_NAME_EXISTS);
    if (codeExists) throw new BadRequestException(ERROR_MESSAGES.CLASS_CODE_EXISTS);
    if (!tutorRow) throw new BadRequestException(ERROR_MESSAGES.TUTOR_NOT_FOUND);
    if (tutorRow.role !== 'TUTOR' && tutorRow.role !== 'ADMIN') {
      throw new BadRequestException(ERROR_MESSAGES.TUTOR_NOT_FOUND);
    }
    if (data.endTime <= data.startTime) {
      throw new BadRequestException(ERROR_MESSAGES.CLASS_END_BEFORE_START);
    }

    let created: Awaited<ReturnType<ClassRepository['create']>>;
    try {
      const row = await this.repo.create({ data });
      if (!row) throw new BadRequestException(ERROR_MESSAGES.CLASS_NAME_EXISTS);
      created = row;
    } catch (err) {
      // lost a race with a concurrent create: the unique index is the source of truth
      if (this.isUniqueViolation(err)) {
        const byName = await this.repo.getClassByField({ field: 'name', value: name });
        throw new BadRequestException(
          byName ? ERROR_MESSAGES.CLASS_NAME_EXISTS : ERROR_MESSAGES.CLASS_CODE_EXISTS,
        );
      }
      throw err;
    }
    await this.notifyTutorAssigned({ actorId: userId, classData: created });
    return created;
  }

  async updateClassService({
    userId,
    role,
    id,
    data,
  }: {
    userId: string;
    role?: string | null;
    id: string;
    data: UpdateClassDto;
  }) {
    if (!userId || !checkUuidValid({ data: userId }))
      throw new BadRequestException(ERROR_MESSAGES.USER_ID_MUST_BE_UUID);
    if (!id || !checkUuidValid({ data: id }))
      throw new BadRequestException(ERROR_MESSAGES.CLASS_ID_MUST_BE_UUID);

    const classData = await this.repo.getClassByField({ field: 'id', value: id });
    if (!classData || !canActOnOwned({ userId, role }, classData.tutorId))
      throw new NotFoundException(ERROR_MESSAGES.CLASS_NOT_FOUND);

    if (data.name && data.name !== classData.name) {
      const nameExtst = await this.repo.getClassByField({ field: 'name', value: data.name });
      if (nameExtst && nameExtst.id !== id)
        throw new BadRequestException(ERROR_MESSAGES.CLASS_NAME_EXISTS);
    }

    if (data.code && data.code !== classData.code) {
      const codeExtst = await this.repo.getClassByField({ field: 'code', value: data.code });
      if (codeExtst && codeExtst.id !== id)
        throw new BadRequestException(ERROR_MESSAGES.CLASS_CODE_EXISTS);
    }

    // Đổi gia sư quản lý lớp: chỉ ADMIN, và gia sư đích phải là TUTOR/ADMIN (như khi tạo lớp).
    if (data.tutorId !== undefined && data.tutorId !== classData.tutorId) {
      if (role !== 'ADMIN') throw new ForbiddenException(ERROR_MESSAGES.PERMISSION_DENIED);
      const newTutor = await this.user.getUserRoleById(data.tutorId);
      if (!newTutor || (newTutor.role !== 'TUTOR' && newTutor.role !== 'ADMIN')) {
        throw new BadRequestException(ERROR_MESSAGES.TUTOR_NOT_FOUND);
      }
    }

    // Kiểm tra khoảng thời gian trên giá trị sau cập nhật (chỉ khi người dùng sửa thời gian).
    if (data.startTime !== undefined || data.endTime !== undefined) {
      const startTime = data.startTime ?? classData.startTime;
      const endTime = data.endTime ?? classData.endTime;
      if (new Date(endTime) <= new Date(startTime)) {
        throw new BadRequestException(ERROR_MESSAGES.CLASS_END_BEFORE_START);
      }
    }

    const { studentIds, ...classFields } = data;
    const uniqueIds = studentIds ? [...new Set(studentIds)] : undefined;
    const maxStudents = data.maxStudents ?? classData.maxStudents ?? DEFAULT_MAX_STUDENTS;

    // Sĩ số sau cập nhật: danh sách mới nếu có studentIds, ngược lại là roster hiện tại.
    // Roster hiện tại chỉ cần đọc khi có thay đổi roster, sĩ số hoặc gia sư lớp.
    const tutorChanged = data.tutorId !== undefined && data.tutorId !== classData.tutorId;
    const needRoster = uniqueIds !== undefined || data.maxStudents !== undefined || tutorChanged;
    const currentIds = needRoster
      ? new Set((await this.repo.getRosterStudentIds({ classId: id })) ?? [])
      : new Set<string>();
    const finalCount = uniqueIds ? uniqueIds.length : currentIds.size;
    if (finalCount > maxStudents) {
      throw new BadRequestException(ERROR_MESSAGES.CLASS_CAPACITY_EXCEEDED);
    }

    // Chỉ kiểm tra học sinh MỚI thêm vào; học sinh đã thuộc lớp giữ nguyên.
    if (uniqueIds) {
      const added = uniqueIds.filter((sid) => !currentIds.has(sid));
      await this.assertAllStudents(added, { userId, role });
    }

    // Quy tắc gia sư: sau cập nhật, mọi học sinh của lớp phải không thuộc lớp nào của gia sư khác.
    if (uniqueIds || tutorChanged) {
      const finalTutorId = data.tutorId ?? classData.tutorId;
      const finalRoster = uniqueIds ?? [...currentIds];
      const conflicts = await this.repo.findStudentIdsWithOtherTutor({
        studentIds: finalRoster,
        tutorId: finalTutorId,
        excludeClassId: id,
      });
      if (conflicts.length > 0) {
        throw new BadRequestException(ERROR_MESSAGES.CLASS_TUTOR_CONFLICT);
      }
    }

    const updated = await this.repo.updateWithRoster({
      id,
      data: classFields,
      studentIds: uniqueIds,
      maxStudents,
    });
    if (updated === 'full') throw new BadRequestException(ERROR_MESSAGES.CLASS_CAPACITY_EXCEEDED);
    if (!updated) throw new NotFoundException(ERROR_MESSAGES.CLASS_NOT_FOUND);
    // Gia sư học sinh theo gia sư lớp: user-service ghi, sau khi roster/gia sư lớp đã commit.
    if (uniqueIds || tutorChanged) {
      const linkIds = uniqueIds ?? [...currentIds];
      if (linkIds.length > 0) {
        await this.userLink.linkStudentsToTutor(
          { id: userId, role },
          { classId: id, studentIds: linkIds },
        );
      }
    }
    if (uniqueIds) {
      // same clean-up as removeStudent: user-service clears the parent/tutor link of a student
      // who no longer has any enrollment
      const kept = new Set(uniqueIds);
      for (const studentId of [...currentIds].filter((sid) => !kept.has(sid))) {
        await this.releaseStudentLink({ id: userId, role }, { classId: id, studentId });
      }
      const newcomers = uniqueIds.filter((sid) => !currentIds.has(sid));
      await this.notifyEnrolled({ actorId: userId, classData: updated, studentIds: newcomers });
    }
    if (tutorChanged) await this.notifyTutorAssigned({ actorId: userId, classData: updated });
    return updated;
  }

  async getClassesService({
    userId,
    query,
  }: {
    userId: string;
    role?: string | null;
    query: GetClassesQueryDto;
  }) {
    if (!userId || (userId && !checkUuidValid({ data: userId })))
      throw new BadRequestException(ERROR_MESSAGES.USER_ID_MUST_BE_UUID);

    const acting = await this.user.getUserRoleById(userId);
    if (!acting) throw new NotFoundException(ERROR_MESSAGES.USER_NOT_EXIST);
    const result = await this.repo.getClasses({
      userId,
      role: acting.role ?? undefined,
      query: { ...query },
    });
    // contact data of classmates is for the owning tutor / admin only (same rule as detail reads)
    return {
      ...result,
      classes: result.classes.map((c) =>
        canActOnOwned({ userId, role: acting.role }, c.tutorId) ? c : this.toPublicClass(c),
      ),
    };
  }

  // light ownership gate for child resources (schedule/session): one class row, no roster join.
  // NotFound (not Forbidden) when the class is missing or owned by someone else.
  async getOwnedClassService({
    userId,
    role,
    id,
  }: {
    userId: string;
    role?: string | null;
    id: string;
  }) {
    if (!id || !checkUuidValid({ data: id }))
      throw new BadRequestException(ERROR_MESSAGES.CLASS_ID_MUST_BE_UUID);
    const classData = await this.repo.getClassByField({ field: 'id', value: id });
    if (!classData || !canActOnOwned({ userId, role }, classData.tutorId))
      throw new NotFoundException(ERROR_MESSAGES.CLASS_NOT_FOUND);
    return classData;
  }

  async getRosterStudentIdsService({ classId }: { classId: string }) {
    return this.repo.getRosterStudentIds({ classId });
  }

  // enrolment check used by other features (e.g. exercise submissions must belong to the class)
  async isStudentInClassService({ classId, studentId }: { classId: string; studentId: string }) {
    return this.repo.isEnrolled({ userId: studentId, classId });
  }

  // public read gate for child resources (schedule/session reads): owner, enrolled student,
  // parent of an enrolled student, or ADMIN. NotFound when the class is missing or not visible.
  async getAccessibleClassService({
    userId,
    role,
    id,
  }: {
    userId: string;
    role?: string | null;
    id: string;
  }) {
    return this.loadAccessibleClass({ userId, role, id });
  }

  //todo : get detail class service ...
  // shared read gate: owner (tutor), enrolled student, or parent of an enrolled student.
  // Missing class and no access both surface as NotFound.
  private async loadAccessibleClass({
    userId,
    role,
    id,
  }: {
    userId: string;
    role?: string | null;
    id: string;
  }) {
    if (!userId || !checkUuidValid({ data: userId }))
      throw new BadRequestException(ERROR_MESSAGES.USER_ID_MUST_BE_UUID);
    if (!id || !checkUuidValid({ data: id }))
      throw new BadRequestException(ERROR_MESSAGES.CLASS_ID_MUST_BE_UUID);

    const classData = await this.repo.getClassByField({ field: 'id', value: id });
    if (!classData) throw new NotFoundException(ERROR_MESSAGES.CLASS_NOT_FOUND);

    const isOwner = canActOnOwned({ userId, role }, classData.tutorId);
    const canAccess =
      isOwner ||
      (await this.repo.isEnrolled({ userId, classId: id })) ||
      (await this.repo.isParentOfEnrolled({ userId, classId: id }));
    if (!canAccess) throw new NotFoundException(ERROR_MESSAGES.CLASS_NOT_FOUND);

    return { classData, isOwner };
  }

  // Contact data (email/phone, parent relationship) is for the owning tutor only. Enrolled
  // students and parents of enrolled students see names and avatars of their classmates.
  private toPublicRoster(rows: RosterRow[]) {
    return rows.map(({ email: _email, phone: _phone, parent, ...student }) => ({
      ...student,
      parent: parent?.id
        ? {
            id: parent.id,
            firstName: parent.firstName,
            lastName: parent.lastName,
            avatar: parent.avatar,
          }
        : null,
    }));
  }

  private toPublicClass<T extends Pick<ClassDetail, 'students'>>(classData: T) {
    return {
      ...classData,
      students: classData.students.map(({ email: _email, phone: _phone, ...student }) => student),
    };
  }

  // detail read: class owner (tutor), an enrolled student, or a parent of an enrolled student —
  // same access rule as getClassWatchService. Anyone else gets NotFound (not Forbidden).
  async getClassService({
    userId,
    role,
    id,
  }: {
    userId: string;
    role?: string | null;
    id: string;
  }) {
    if (!userId || !checkUuidValid({ data: userId }))
      throw new BadRequestException(ERROR_MESSAGES.USER_ID_MUST_BE_UUID);
    if (!id || !checkUuidValid({ data: id }))
      throw new BadRequestException(ERROR_MESSAGES.CLASS_ID_MUST_BE_UUID);

    const classData = await this.repo.getClass({ id });
    if (!classData) throw new NotFoundException(ERROR_MESSAGES.CLASS_NOT_FOUND);

    const isOwner = canActOnOwned({ userId, role }, classData.tutorId);
    const canAccess =
      isOwner ||
      (await this.repo.isEnrolled({ userId, classId: id })) ||
      (await this.repo.isParentOfEnrolled({ userId, classId: id }));
    if (!canAccess) throw new NotFoundException(ERROR_MESSAGES.CLASS_NOT_FOUND);

    return isOwner ? classData : this.toPublicClass(classData);
  }

  /**
   * Báo gia sư được phân công lớp (admin tạo lớp cho gia sư khác, hoặc đổi gia sư lớp).
   * Không báo khi người thao tác chính là gia sư đó.
   */
  private async notifyTutorAssigned({
    actorId,
    classData,
  }: {
    actorId: string;
    classData: { id: string; name: string; tutorId: string };
  }) {
    if (classData.tutorId === actorId) return;
    await this.notifier.notifyUsers({
      role: NOTIFICATION_SYSTEM_ROLE,
      senderId: actorId,
      recipients: [classData.tutorId],
      type: 'TUTOR',
      title: `Bạn được phân công dạy lớp ${classData.name}`,
      content: `Bạn được phân công làm gia sư của lớp ${classData.name}.`,
      redirectUrl: `/classes/${classData.id}`,
    });
  }

  /**
   * Báo khi học sinh được thêm vào lớp: học sinh, phụ huynh của họ, và gia sư lớp (khi người thao tác
   * không phải gia sư đó, vd admin). Quyền đã kiểm ở trên nên gửi role SYSTEM.
   */
  private async notifyEnrolled({
    actorId,
    classData,
    studentIds,
  }: {
    actorId: string;
    classData: { id: string; name: string; tutorId: string };
    studentIds: string[];
  }) {
    if (studentIds.length === 0) return;
    const rows = await this.user.getUserRolesByIds(studentIds);
    const parentIds = rows.map((row) => row.parentId);
    const redirectUrl = `/classes/${classData.id}`;
    const tasks = [
      this.notifier.notifyUsers({
        role: NOTIFICATION_SYSTEM_ROLE,
        senderId: actorId,
        recipients: studentIds,
        type: 'STUDENT',
        title: `Bạn đã được thêm vào lớp ${classData.name}`,
        content: `Bạn đã được thêm vào lớp ${classData.name}.`,
        redirectUrl,
      }),
      this.notifier.notifyUsers({
        role: NOTIFICATION_SYSTEM_ROLE,
        senderId: actorId,
        recipients: parentIds,
        type: 'STUDENT',
        studentId: null,
        title: `Con của bạn đã được thêm vào lớp ${classData.name}`,
        content: `Con của bạn đã được thêm vào lớp ${classData.name}.`,
        redirectUrl,
      }),
    ];
    if (classData.tutorId !== actorId) {
      tasks.push(
        this.notifier.notifyUsers({
          role: NOTIFICATION_SYSTEM_ROLE,
          senderId: actorId,
          recipients: [classData.tutorId],
          type: 'TUTOR',
          title: `Có ${studentIds.length} học sinh mới trong lớp ${classData.name}`,
          content: `${studentIds.length} học sinh đã được thêm vào lớp ${classData.name}.`,
          redirectUrl,
        }),
      );
    }
    await Promise.all(tasks);
  }

  // add one student (studentIds of length 1) or bulk students into a single class
  async addStudentsService({
    userId,
    role,
    classId,
    data,
  }: {
    userId: string;
    role?: string | null;
    classId: string;
    data: AddStudentsDto;
  }) {
    if (!userId || !checkUuidValid({ data: userId }))
      throw new BadRequestException(ERROR_MESSAGES.USER_ID_MUST_BE_UUID);
    if (!classId || !checkUuidValid({ data: classId }))
      throw new BadRequestException(ERROR_MESSAGES.CLASS_ID_MUST_BE_UUID);

    // the class must exist and be owned by the acting tutor (ADMIN bypasses ownership)
    const classData = await this.repo.getClassByField({ field: 'id', value: classId });
    if (!classData || !canActOnOwned({ userId, role }, classData.tutorId))
      throw new NotFoundException(ERROR_MESSAGES.CLASS_NOT_FOUND);

    // dedupe input, then verify every id references an existing STUDENT user
    const studentIds = [...new Set(data.studentIds)];
    await this.assertAllStudents(studentIds, { userId, role });

    // không vượt sĩ số tối đa (chỉ tính học sinh chưa thuộc lớp)
    const roster = new Set((await this.repo.getRosterStudentIds({ classId })) ?? []);
    const newcomers = studentIds.filter((sid) => !roster.has(sid));
    const maxStudents = classData.maxStudents ?? DEFAULT_MAX_STUDENTS;
    if (roster.size + newcomers.length > maxStudents) {
      throw new BadRequestException(ERROR_MESSAGES.CLASS_CAPACITY_EXCEEDED);
    }

    // Quy tắc gia sư: học sinh đang thuộc lớp của gia sư khác thì không thêm được.
    const conflicts = await this.repo.findStudentIdsWithOtherTutor({
      studentIds,
      tutorId: classData.tutorId,
      excludeClassId: classId,
    });
    if (conflicts.length > 0) {
      throw new BadRequestException(ERROR_MESSAGES.CLASS_TUTOR_CONFLICT);
    }

    const inserted = await this.repo.addStudents({ classId, studentIds, maxStudents });
    if (!inserted) throw new BadRequestException(ERROR_MESSAGES.CLASS_CAPACITY_EXCEEDED);
    // Gia sư học sinh theo gia sư lớp: user-service ghi. Gọi với mọi id yêu cầu (idempotent) để retry có tác dụng.
    await this.userLink.linkStudentsToTutor({ id: userId, role }, { classId, studentIds });
    const addedIds = inserted.map((row) => row.studentId);

    await this.notifyEnrolled({ actorId: userId, classData, studentIds: addedIds });

    return {
      classId,
      added: addedIds.length,
      skipped: studentIds.length - addedIds.length, // already enrolled
      studentIds: addedIds,
    };
  }

  /** The removal is already committed: a user-service failure must not turn it into an error. */
  private async releaseStudentLink(
    actor: { id: string; role?: string | null },
    link: { classId: string; studentId: string },
  ) {
    try {
      await this.userLink.releaseStudentParent(actor, link);
    } catch (error) {
      this.logger.warn(`releaseStudentParent failed: ${(error as Error).message}`);
    }
  }

  async removeStudentService({
    userId,
    role,
    classId,
    studentId,
  }: {
    userId: string;
    role?: string | null;
    classId: string;
    studentId: string;
  }) {
    if (!userId || !checkUuidValid({ data: userId }))
      throw new BadRequestException(ERROR_MESSAGES.USER_ID_MUST_BE_UUID);
    if (!classId || !checkUuidValid({ data: classId }))
      throw new BadRequestException(ERROR_MESSAGES.CLASS_ID_MUST_BE_UUID);
    if (!studentId || !checkUuidValid({ data: studentId }))
      throw new BadRequestException(ERROR_MESSAGES.STUDENT_NOT_FOUND);

    // same ownership rule as addStudents: only the class's tutor (or ADMIN) may change its roster
    const classData = await this.repo.getClassByField({ field: 'id', value: classId });
    if (!classData || !canActOnOwned({ userId, role }, classData.tutorId))
      throw new NotFoundException(ERROR_MESSAGES.CLASS_NOT_FOUND);

    const removed = await this.repo.removeStudent({ classId, studentId });
    if (removed === 0) throw new NotFoundException(ERROR_MESSAGES.STUDENT_NOT_IN_CLASS);
    // user-service clears the parent link once the student has no enrollment left
    await this.releaseStudentLink({ id: userId, role }, { classId, studentId });

    return { classId, studentId, removed: true };
  }

  async delClassService({
    userId,
    role,
    id,
  }: {
    userId: string;
    role?: string | null;
    id: string;
  }) {
    if (!userId || (userId && !checkUuidValid({ data: userId })))
      throw new BadRequestException(ERROR_MESSAGES.USER_ID_MUST_BE_UUID);
    if (!id || !checkUuidValid({ data: id }))
      throw new BadRequestException(ERROR_MESSAGES.CLASS_ID_MUST_BE_UUID);

    if (!(await this.user.userExists(userId)))
      throw new NotFoundException(ERROR_MESSAGES.USER_NOT_EXIST);
    const classData = await this.repo.getClassByField({ field: 'id', value: id });
    if (!classData) throw new NotFoundException(ERROR_MESSAGES.CLASS_NOT_FOUND);
    if (!canActOnOwned({ userId, role }, classData.tutorId))
      throw new NotFoundException(ERROR_MESSAGES.CLASS_NOT_FOUND);

    // deleting cascades to enrollments, attendances, sessions and schedules: the class must be
    // empty first, and its financial history must be kept.
    if (await this.repo.hasStudents({ classId: id }))
      throw new ConflictException(ERROR_MESSAGES.CLASS_HAS_STUDENTS);
    if (await this.repo.hasTuitionHistory({ classId: id }))
      throw new ConflictException(ERROR_MESSAGES.CLASS_HAS_TUITION_HISTORY);
    if (await this.repo.hasCompletedSessions({ classId: id }))
      throw new ConflictException(ERROR_MESSAGES.CLASS_HAS_COMPLETED_SESSIONS);

    const deleted = await this.repo.delClass({ id });
    if (!deleted) throw new NotFoundException(ERROR_MESSAGES.CLASS_NOT_FOUND);

    return { id };
  }

  // list a class's learning materials (theory + exercise files) resolved through its curriculum.
  // Returns lessons each carrying theoryUrls/exerciseUrls so the FE can render either list.
  async getClassMaterialsService({
    userId,
    role,
    id,
  }: {
    userId: string;
    role?: string | null;
    id: string;
  }) {
    const { classData } = await this.loadAccessibleClass({ userId, role, id });

    const classSummary = {
      id: classData.id,
      name: classData.name,
      subject: classData.subject,
      curriculumId: classData.curriculumId,
    };

    if (!classData.curriculumId) {
      return { class: classSummary, lessons: [], theoryCount: 0, exerciseCount: 0 };
    }

    const allLessons = await this.repo.getMaterials({ curriculumId: classData.curriculumId });
    const lessons = canActOnOwned({ userId, role }, classData.tutorId)
      ? allLessons
      : await this.visibleMaterialsFor(id, allLessons);
    const theoryCount = lessons.reduce((n, l) => n + (l.theoryUrls?.length ?? 0), 0);
    const exerciseCount = lessons.reduce((n, l) => n + (l.exerciseUrls?.length ?? 0), 0);

    return { class: classSummary, lessons, theoryCount, exerciseCount };
  }

  /**
   * Học sinh/phụ huynh chỉ thấy file của bài khi tutor đã gắn file đó vào một buổi học của lớp,
   * hoặc khi có buổi học của bài đó đã kết thúc (COMPLETED) — khi đó hiện toàn bộ file của bài.
   */
  private async visibleMaterialsFor<
    T extends { id: string; theoryUrls: unknown; exerciseUrls: unknown },
  >(classId: string, lessons: T[]) {
    const grants = await this.repo.getSessionFileGrants({ classId });
    const fileUrls = (files: unknown): string[] =>
      Array.isArray(files)
        ? files
            .map((f) => (f as { url?: unknown } | null)?.url)
            .filter((u): u is string => typeof u === 'string')
        : [];
    return lessons.map((lesson) => {
      const own = grants.filter((g) => g.lessonId === lesson.id);
      const completed = own.filter((g) => g.status === 'COMPLETED');
      const released = completed.length > 0;
      const assignedTheory = new Set(own.flatMap((g) => fileUrls(g.theoryUrls)));
      const keep = (files: unknown, assigned: Set<string>): unknown[] => {
        if (!Array.isArray(files)) return [];
        const list: unknown[] = files;
        if (released) return list;
        return list.filter((f) => assigned.has((f as { url?: string } | null)?.url ?? ''));
      };
      // Theory uploaded on any non-cancelled session is shared; exercises only once it has ended
      // (same gate as session detail and file access).
      const theory = own
        .filter((g) => g.status !== 'CANCELLED')
        .flatMap((g) => (Array.isArray(g.theoryUrls) ? (g.theoryUrls as unknown[]) : []));
      const exercises = completed.flatMap((g) =>
        Array.isArray(g.exerciseUrls) ? (g.exerciseUrls as unknown[]) : [],
      );
      const merge = (base: unknown[], extra: unknown[]): unknown[] => {
        const seen = new Set(fileUrls(base));
        const added = extra.filter((f) => {
          const u = (f as { url?: string } | null)?.url ?? '';
          if (!u || seen.has(u)) return false;
          seen.add(u);
          return true;
        });
        return [...base, ...added];
      };
      return {
        ...lesson,
        theoryUrls: merge(keep(lesson.theoryUrls, assignedTheory), theory),
        exerciseUrls: merge(keep(lesson.exerciseUrls, new Set()), exercises),
      };
    });
  }

  // aggregated overview for the STUDENT/PARENT "watch" page: class + recent session + weekly
  // schedule + roster in one call. Access: class owner (tutor), an enrolled student, or a
  // parent of an enrolled student — same rule as SessionService.getSessionService.
  async getClassWatchService({
    userId,
    role,
    id,
  }: {
    userId: string;
    role?: string | null;
    id: string;
  }) {
    const { classData, isOwner } = await this.loadAccessibleClass({ userId, role, id });

    const [students, schedules, recentSessionRow, tutor] = await Promise.all([
      this.repo.getAllStudent({ id }).then((rows) => (isOwner ? rows : this.toPublicRoster(rows))),
      this.repo.getSchedulesByClass({ classId: id }),
      this.repo.getRecentSessionByClass({ classId: id }),
      classData.tutorId ? this.repo.getPublicTutor({ tutorId: classData.tutorId }) : null,
    ]);

    // hide bài tập (exerciseUrls) from non-owners until the session has ended — mirrors
    // SessionService.gateExercises.
    const recentSession =
      recentSessionRow && !isOwner && recentSessionRow.status !== 'COMPLETED'
        ? { ...recentSessionRow, exerciseUrls: [] }
        : recentSessionRow;

    return { class: classData, tutor, recentSession: recentSession ?? null, schedules, students };
  }

  async getAllStudentsService({
    userId,
    role,
    id,
  }: {
    userId: string;
    role?: string | null;
    id: string;
  }) {
    const { isOwner } = await this.loadAccessibleClass({ userId, role, id });
    const roster = await this.repo.getAllStudent({ id });
    return isOwner ? roster : this.toPublicRoster(roster);
  }
}
