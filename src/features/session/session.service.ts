import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ERROR_MESSAGES } from 'src/data/constants';
import {
  CreateSessionDto,
  CreateSessionsDto,
  GetSessionsQueryDto,
  UpdateSessionDto,
} from '@packages/entities/session';
import { canActOnOwned, checkUuidValid, isAdminRole } from '@packages/helpers';
import { SessionRepository } from './session.repository';
import { ClassService } from '../class/class.service';
import { LessonService } from '../lesson/lesson.service';
import { UserService } from '../user/user.service';
import { NotificationNotifier } from '../notification/notification.notifier';
import { FileAccessService } from '../../database/file-access.service';

const formatVn = (value: unknown) => {
  const d = new Date(value as string);
  return Number.isNaN(d.getTime())
    ? ''
    : d.toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
};

@Injectable()
export class SessionService {
  private readonly logger = new Logger(SessionService.name);
  constructor(
    private readonly repo: SessionRepository,
    private readonly classService: ClassService,
    private readonly lessonService: LessonService,
    private readonly userService: UserService,
    private readonly notifier: NotificationNotifier,
    private readonly fileAccess: FileAccessService,
  ) {}

  /** Thông báo cho mọi học sinh trong lớp (lỗi chỉ log, không ảnh hưởng nghiệp vụ). */
  private async notifyClassStudents({
    userId,
    role,
    classId,
    sessionId,
    title,
    content,
  }: {
    userId: string;
    role?: string | null;
    classId: string;
    /** Buổi liên quan: có thì thông báo mở thẳng trang buổi, không thì mở trang lớp. */
    sessionId?: string;
    title: string;
    content: string;
  }) {
    try {
      const roster = await this.classService.getRosterStudentIdsService({ classId });
      await this.notifier.notifyUsers({
        role,
        senderId: userId,
        recipients: roster ?? [],
        type: 'STUDENT',
        title,
        content,
        redirectUrl: sessionId
          ? `/classes/${classId}/sessions/${sessionId}`
          : `/classes/${classId}`,
      });
    } catch (error) {
      this.logger.warn(`Gửi thông báo buổi học thất bại: ${(error as Error).message}`);
    }
  }

  private async resolveSessionRefs({
    defaultTutorId,
    lessonId,
    tutorId,
  }: {
    defaultTutorId: string;
    lessonId?: string | null;
    tutorId?: string | null;
  }): Promise<{ lessonId: string | null; tutorId: string }> {
    if (lessonId) {
      const lesson = await this.lessonService.getLessonByIdService({ id: lessonId });
      if (!lesson) throw new NotFoundException(ERROR_MESSAGES.LESSON_NOT_FOUND);
    }

    // the session tutor is always the class tutor (same rule as update): grading and homework
    // authority follow this id, so another tutor must not be recorded on someone else's class
    if (tutorId && tutorId !== defaultTutorId) {
      throw new NotFoundException(ERROR_MESSAGES.TUTOR_NOT_FOUND);
    }

    return { lessonId: lessonId ?? null, tutorId: tutorId ?? defaultTutorId };
  }

  // write gate: the class owner (tutor) or ADMIN; returns the class row (its tutorId is the default)
  private async assertClassOwner({
    userId,
    role,
    classId,
  }: {
    userId: string;
    role?: string | null;
    classId: string;
  }) {
    return this.classService.getOwnedClassService({ userId, role, id: classId });
  }

  // sessionNumber is unique per class (enforced here, not by a DB constraint: existing rows may
  // already collide). Rejects numbers already stored in the class and duplicates inside a payload.
  private async assertSessionNumbersFree({
    classId,
    numbers,
    excludeId,
  }: {
    classId: string;
    numbers: number[];
    excludeId?: string;
  }) {
    const requested = numbers.filter((n) => n !== undefined && n !== null);
    if (new Set(requested).size !== requested.length)
      throw new ConflictException(ERROR_MESSAGES.SESSION_NUMBER_DUPLICATE);
    if (requested.length === 0) return;
    const taken = await this.repo.findTakenSessionNumbers({
      classId,
      numbers: requested,
      excludeId,
    });
    if (taken.length > 0) throw new ConflictException(ERROR_MESSAGES.SESSION_NUMBER_DUPLICATE);
  }

  // session.startAt / endAt arrive as ISO strings over RMQ; the end must be after the start
  private assertSessionTimeRange(startAt: unknown, endAt: unknown) {
    if (startAt === undefined || startAt === null || endAt === undefined || endAt === null) return;
    const start = new Date(startAt as string).getTime();
    const end = new Date(endAt as string).getTime();
    if (Number.isNaN(start) || Number.isNaN(end) || end <= start)
      throw new BadRequestException(ERROR_MESSAGES.TIME_RANGE_INVALID);
  }

  // a session counts as "ended" only once the tutor marks it COMPLETED — students and parents
  // may see the assigned exercises (bài tập) only after this point (a SCHEDULED/ONGOING session
  // whose planned end time has merely passed does NOT unlock them).
  private isSessionEnded(session: { status: string }) {
    return session.status === 'COMPLETED';
  }

  // hide session.exerciseUrls from non-owners (student/parent) until the session has ended
  private gateExercises<T extends { status: string; exerciseUrls?: unknown }>(
    session: T,
    isOwner: boolean,
  ): T {
    if (isOwner || this.isSessionEnded(session)) return session;
    return { ...session, exerciseUrls: [] };
  }

  private async loadOwnedSession({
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
      throw new BadRequestException(ERROR_MESSAGES.SESSION_ID_MUST_BE_UUID);

    const session = await this.repo.getById({ id });
    if (!session) throw new NotFoundException(ERROR_MESSAGES.SESSION_NOT_FOUND);

    const classData = await this.assertClassOwner({ userId, role, classId: session.classId });
    return { session, classData };
  }

  async createSessionService({
    userId,
    role,
    data,
  }: {
    userId: string;
    role?: string | null;
    data: CreateSessionDto;
  }) {
    if (!userId || !checkUuidValid({ data: userId }))
      throw new BadRequestException(ERROR_MESSAGES.USER_ID_MUST_BE_UUID);

    this.assertSessionTimeRange(data.startAt, data.endAt);
    const classData = await this.assertClassOwner({ userId, role, classId: data.classId });
    await this.assertSessionNumbersFree({ classId: data.classId, numbers: [data.sessionNumber] });
    await this.fileAccess.assertKeysUsable({
      userId,
      role,
      files: [...(data.theoryUrls ?? []), ...(data.exerciseUrls ?? [])],
    });
    const refs = await this.resolveSessionRefs({
      defaultTutorId: classData.tutorId,
      lessonId: data.lessonId,
      tutorId: data.tutorId,
    });
    const created = await this.repo.create({ data: { ...data, ...refs } });
    if (!created) throw new ConflictException(ERROR_MESSAGES.SESSION_NUMBER_DUPLICATE);
    await this.assignHomeworkOnCreate(role, created);
    const when = formatVn(created?.startAt ?? data.startAt);
    await this.notifyClassStudents({
      userId,
      role,
      classId: data.classId,
      title: 'Lịch học mới',
      content: `Buổi ${data.sessionNumber}${data.title ? `: ${data.title}` : ''}${when ? ` — ${when}` : ''}`,
    });
    return created;
  }

  async createSessionsService({
    userId,
    role,
    data,
  }: {
    userId: string;
    role?: string | null;
    data: CreateSessionsDto;
  }) {
    if (!userId || !checkUuidValid({ data: userId }))
      throw new BadRequestException(ERROR_MESSAGES.USER_ID_MUST_BE_UUID);

    for (const session of data.sessions)
      this.assertSessionTimeRange(session.startAt, session.endAt);
    const classData = await this.assertClassOwner({ userId, role, classId: data.classId });
    await this.assertSessionNumbersFree({
      classId: data.classId,
      numbers: data.sessions.map((session) => session.sessionNumber),
    });
    await this.fileAccess.assertKeysUsable({
      userId,
      role,
      files: data.sessions.flatMap((session) => [
        ...(session.theoryUrls ?? []),
        ...(session.exerciseUrls ?? []),
      ]),
    });
    // resolve each distinct lesson/tutor once, not once per session
    const refCache = new Map<string, Promise<{ lessonId: string | null; tutorId: string }>>();
    const resolveRefs = (lessonId?: string | null, tutorId?: string | null) => {
      const key = `${lessonId ?? ''}|${tutorId ?? ''}`;
      let pending = refCache.get(key);
      if (!pending) {
        pending = this.resolveSessionRefs({
          defaultTutorId: classData.tutorId,
          lessonId,
          tutorId,
        });
        refCache.set(key, pending);
      }
      return pending;
    };
    const items = await Promise.all(
      data.sessions.map(async (session) => ({
        ...session,
        ...(await resolveRefs(session.lessonId, session.tutorId)),
      })),
    );
    const created = await this.repo.createMany({ classId: data.classId, items });
    if (!created) throw new ConflictException(ERROR_MESSAGES.SESSION_NUMBER_DUPLICATE);
    for (const session of created) await this.assignHomeworkOnCreate(role, session);
    if (items.length === 1) {
      const [only] = items;
      const when = formatVn(only.startAt);
      await this.notifyClassStudents({
        userId,
        role,
        classId: data.classId,
        title: 'Lịch học mới',
        content: `Buổi ${only.sessionNumber}${only.title ? `: ${only.title}` : ''}${when ? ` — ${when}` : ''}`,
      });
    } else if (items.length > 1) {
      await this.notifyClassStudents({
        userId,
        role,
        classId: data.classId,
        title: 'Lịch học mới',
        content: `Lớp có ${items.length} buổi học mới được thêm vào lịch.`,
      });
    }
    return created;
  }

  async getSessionsService({
    userId,
    role,
    query,
  }: {
    userId: string;
    role?: string | null;
    query: GetSessionsQueryDto;
  }) {
    if (!userId || !checkUuidValid({ data: userId }))
      throw new BadRequestException(ERROR_MESSAGES.USER_ID_MUST_BE_UUID);

    const result = await this.repo.getAll({ userId, role, query });
    return {
      ...result,
      sessions: result.sessions.map((session) =>
        this.gateExercises(session, canActOnOwned({ userId, role }, session.class?.tutorId)),
      ),
    };
  }

  async getSessionsByClassService({
    userId,
    role,
    classId,
  }: {
    userId: string;
    role?: string | null;
    classId: string;
  }) {
    if (!userId || !checkUuidValid({ data: userId }))
      throw new BadRequestException(ERROR_MESSAGES.USER_ID_MUST_BE_UUID);

    await this.assertClassOwner({ userId, role, classId });
    return this.repo.getByClass({ classId });
  }

  // detail read is allowed for the class tutor (owner) OR an enrolled student
  async getSessionService({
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
      throw new BadRequestException(ERROR_MESSAGES.SESSION_ID_MUST_BE_UUID);

    const detail = await this.repo.getDetailById({ id });
    if (!detail) throw new NotFoundException(ERROR_MESSAGES.SESSION_NOT_FOUND);

    // access: class tutor (owner), an enrolled student, or a parent of an enrolled student
    const isOwner = canActOnOwned({ userId, role }, detail.class?.tutorId);
    const canAccess =
      isOwner ||
      (await this.repo.isEnrolled({ userId, classId: detail.classId })) ||
      (await this.repo.isParentOfEnrolled({ userId, classId: detail.classId }));
    if (!canAccess) throw new NotFoundException(ERROR_MESSAGES.SESSION_NOT_FOUND);

    // students & parents only see the assigned exercises after the session has ended
    return this.gateExercises(detail, isOwner);
  }

  async updateSessionService({
    userId,
    role,
    id,
    data,
  }: {
    userId: string;
    role?: string | null;
    id: string;
    data: UpdateSessionDto;
  }) {
    const { session: current, classData } = await this.loadOwnedSession({ userId, role, id });
    // leaving COMPLETED would unlock delete and attendance edits, so only ADMIN may do it
    if (current.status === 'COMPLETED' && data.status && data.status !== 'COMPLETED') {
      if (!isAdminRole(role))
        throw new ConflictException(ERROR_MESSAGES.SESSION_COMPLETED_STATUS_LOCKED);
    }
    // completing, or changing the exercise files of an already completed session
    const completing =
      (data.status ?? current.status) === 'COMPLETED' &&
      (current.status !== 'COMPLETED' || data.exerciseUrls !== undefined);

    // Every check runs (reads only) BEFORE the first write: time bounds, sessionNumber, the
    // session tutor, and the homework roster. Completing the session then writes the status and
    // the homework rows in ONE transaction, so a failed assignment leaves the session un-completed
    // and "complete" can be retried (assignment is idempotent).
    await this.fileAccess.assertKeysUsable({
      userId,
      role,
      files: [...(data.theoryUrls ?? []), ...(data.exerciseUrls ?? [])],
    });
    const next = await this.prepareSessionUpdate({
      id,
      data,
      current,
      classTutorId: classData.tutorId,
    });
    const homework = {
      role,
      id,
      classId: current.classId,
      // homework belongs to whoever teaches the class now
      tutorId: classData.tutorId,
      title: data.title ?? current.title,
      sessionNumber: data.sessionNumber ?? current.sessionNumber,
      exerciseUrls: data.exerciseUrls ?? current.exerciseUrls,
      exerciseDueAt: data.exerciseDueAt ?? current.exerciseDueAt,
      // Hạn nộp hiển thị trên UI là endAt của buổi khi chưa đặt exerciseDueAt riêng.
      endAt: data.endAt ?? current.endAt,
    };
    const newStudentIds = completing ? await this.planHomework(homework) : [];

    const updated = completing
      ? await this.repo.updateWithHomework({
          id,
          data: next.data,
          homework:
            newStudentIds.length > 0
              ? { tutorId: classData.tutorId, studentIds: newStudentIds }
              : null,
        })
      : await this.repo.update({ id, data: next.data });
    // notify only after the commit: students must not hear about homework of an un-completed session
    if (updated && newStudentIds.length > 0) {
      await this.notifyHomeworkAssigned(homework, newStudentIds);
    }
    await this.notifySessionChange({ userId, role, data, current });
    return updated;
  }

  /** Hủy/hoãn hoặc đổi lịch/địa điểm → báo học sinh trong lớp. */
  private async notifySessionChange({
    userId,
    role,
    data,
    current,
  }: {
    userId: string;
    role?: string | null;
    data: UpdateSessionDto;
    current: {
      id: string;
      classId: string;
      sessionNumber: number;
      title: string | null;
      startAt: Date;
      endAt: Date;
      location: string | null;
      status: string;
    };
  }) {
    const label = `Buổi ${data.sessionNumber ?? current.sessionNumber}${(data.title ?? current.title) ? `: ${data.title ?? current.title}` : ''}`;
    const newStatus = data.status;
    if (
      newStatus &&
      newStatus !== current.status &&
      (newStatus === 'CANCELLED' || newStatus === 'POSTPONED')
    ) {
      await this.notifyClassStudents({
        userId,
        role,
        classId: current.classId,
        sessionId: current.id,
        title: newStatus === 'CANCELLED' ? 'Buổi học bị hủy' : 'Buổi học được hoãn',
        content: label,
      });
      return;
    }
    if (newStatus === 'COMPLETED' && current.status !== 'COMPLETED') return;

    const changes: string[] = [];
    const time = (v: unknown) => new Date(v as string).getTime();
    if (data.startAt !== undefined && time(data.startAt) !== time(current.startAt))
      changes.push(`Giờ bắt đầu mới: ${formatVn(data.startAt)}`);
    if (data.endAt !== undefined && time(data.endAt) !== time(current.endAt))
      changes.push(`Giờ kết thúc mới: ${formatVn(data.endAt)}`);
    if (data.location !== undefined && (data.location ?? null) !== (current.location ?? null))
      changes.push(`Địa điểm mới: ${data.location || 'chưa xác định'}`);
    if (changes.length === 0) return;
    await this.notifyClassStudents({
      userId,
      role,
      classId: current.classId,
      sessionId: current.id,
      title: 'Buổi học thay đổi lịch/địa điểm',
      content: `${label} — ${changes.join('; ')}`,
    });
  }

  /** A session logged as already COMPLETED hands out its homework like a completion does. */
  private async assignHomeworkOnCreate(
    role: string | null | undefined,
    session: NonNullable<Awaited<ReturnType<SessionRepository['create']>>>,
  ) {
    if (session.status !== 'COMPLETED') return;
    const homework = { ...session, role };
    const studentIds = await this.planHomework(homework);
    if (studentIds.length === 0 || !session.tutorId) return;
    await this.repo.updateWithHomework({
      id: session.id,
      data: {},
      homework: { tutorId: session.tutorId, studentIds },
    });
    await this.notifyHomeworkAssigned(homework, studentIds);
  }

  /** Reads only: roster students who have no exercise row for this session yet. */
  private async planHomework(session: {
    /** Vai trò người kết thúc buổi — gateway/notification kiểm quyền theo role này. */
    role?: string | null;
    id: string;
    classId: string;
    tutorId: string | null;
    title: string | null;
    sessionNumber: number;
    exerciseUrls: unknown;
    exerciseDueAt: Date | string | null;
  }): Promise<string[]> {
    if (!Array.isArray(session.exerciseUrls) || session.exerciseUrls.length === 0) return [];
    if (!session.tutorId) return [];

    const roster = await this.classService.getRosterStudentIdsService({ classId: session.classId });
    const already = new Set(await this.repo.findExerciseStudentIds({ sessionId: session.id }));
    return roster.filter((studentId) => !already.has(studentId));
  }

  /** Gửi thông báo "bài tập mới" cho các học sinh vừa được giao (gọi sau khi buổi đã lưu). */
  private async notifyHomeworkAssigned(
    session: {
      role?: string | null;
      id: string;
      classId: string;
      tutorId: string | null;
      title: string | null;
      sessionNumber: number;
      exerciseDueAt: Date | string | null;
      endAt?: Date | string | null;
    },
    studentIds: string[],
  ) {
    if (!session.tutorId) return;
    // exerciseDueAt có thể đến dưới dạng chuỗi ISO (RPC) nên luôn parse lại
    const dueSource = session.exerciseDueAt ?? session.endAt ?? null;
    const dueAt = dueSource ? new Date(dueSource) : null;
    const due =
      dueAt && !Number.isNaN(dueAt.getTime())
        ? `Hạn nộp: ${dueAt.toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })}`
        : 'Chưa có hạn nộp';
    const title = `Buổi ${session.sessionNumber}${session.title ? `: ${session.title}` : ''}`;
    // NotificationNotifier gửi từng người nhận và chỉ log lỗi (không làm fail việc kết thúc buổi)
    await this.notifier.notifyUsers({
      role: session.role,
      senderId: session.tutorId,
      recipients: studentIds,
      type: 'STUDENT',
      title: 'Bài tập mới cần nộp',
      content: `${title} đã có bài tập về nhà.`,
      subContent: due,
      redirectUrl: `/classes/${session.classId}/sessions/${session.id}/exercise`,
    });
  }

  // reads only: validates every field the update changes and returns the payload to write
  private async prepareSessionUpdate({
    id,
    data,
    current,
    classTutorId,
  }: {
    id: string;
    data: UpdateSessionDto;
    current: {
      classId: string;
      lessonId: string | null;
      tutorId: string | null;
      sessionNumber: number;
      startAt: Date;
      endAt: Date;
      status: string;
    };
    classTutorId: string;
  }): Promise<{ data: UpdateSessionDto; tutorId: string | null }> {
    // partial update: check the new bounds against the stored ones
    this.assertSessionTimeRange(data.startAt ?? current.startAt, data.endAt ?? current.endAt);

    if (data.sessionNumber !== undefined && data.sessionNumber !== current.sessionNumber)
      await this.assertSessionNumbersFree({
        classId: current.classId,
        numbers: [data.sessionNumber],
        excludeId: id,
      });

    if (data.tutorId !== undefined && data.tutorId !== current.tutorId) {
      // the session tutor is the class tutor: grading and homework authority follow this id
      if (data.tutorId !== classTutorId)
        throw new NotFoundException(ERROR_MESSAGES.TUTOR_NOT_FOUND);
      // once a student has submitted work on this session, its tutor must not move
      if (await this.repo.hasSubmittedExercises({ sessionId: id }))
        throw new ConflictException(ERROR_MESSAGES.SESSION_TUTOR_LOCKED);
    }

    // re-validate changed FKs exactly as create does (role must be TUTOR/ADMIN)
    if (data.lessonId !== undefined || data.tutorId !== undefined) {
      const refs = await this.resolveSessionRefs({
        defaultTutorId: classTutorId,
        lessonId: data.lessonId !== undefined ? data.lessonId : current.lessonId,
        tutorId: data.tutorId,
      });
      return { data: { ...data, ...refs }, tutorId: refs.tutorId };
    }
    return { data, tutorId: current.tutorId };
  }

  async delSessionService({
    userId,
    role,
    id,
  }: {
    userId: string;
    role?: string | null;
    id: string;
  }) {
    const { session } = await this.loadOwnedSession({ userId, role, id });
    // a finished session carries attendance (cascade-deleted) and graded work; keep the record
    if (session.status === 'COMPLETED')
      throw new ConflictException(ERROR_MESSAGES.SESSION_COMPLETED_DELETE_NOT_ALLOWED);
    if (await this.repo.hasRecords({ sessionId: id }))
      throw new ConflictException(ERROR_MESSAGES.SESSION_HAS_RECORDS);

    const deleted = await this.repo.del({ id });
    if (!deleted) throw new NotFoundException(ERROR_MESSAGES.SESSION_NOT_FOUND);

    return { id };
  }
}
