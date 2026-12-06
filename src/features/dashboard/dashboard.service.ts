import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ERROR_MESSAGES } from 'src/data/constants';
import { checkUuidValid } from '@packages/helpers';
import {
  DashboardRepository,
  type MonthlyRow,
  type TodayScheduleRow,
} from './dashboard.repository';
import { UserService } from '../user/user.service';
import { RmqProducer } from '../rabbitmq/rmq.producer';

export type RecentNotification = Record<string, unknown>;

export interface DashboardUserStats {
  total: number;
  active: number;
  newThisMonth: number;
  byRole: Record<'ADMIN' | 'TUTOR' | 'STUDENT' | 'PARENT', number>;
}

export interface DashboardOverview {
  role: string;
  stats: {
    classesCount: number;
    studentsCount: number;
    sessionsThisWeek: number;
    sessionsCompletedThisWeek: number;
    sessionsTodayCompleted: number;
    sessionsTodayPending: number;
    revenueThisMonth: number;
    overdueTuitionCount: number;
    unpaidTuitionAmount: number;
    /** PARENT: number of linked children. */
    childrenCount: number;
    /** STUDENT/PARENT: assignments assigned or sent back for resubmit. */
    assignmentsPending: number;
    /** TUTOR: submitted assignments waiting for a grade. */
    assignmentsToGrade: number;
    /** STUDENT/PARENT: graded assignments. */
    assignmentsGraded: number;
  };
  /** ADMIN only: user counts across the system. */
  users: DashboardUserStats | null;
  todaySchedule: TodayScheduleRow[];
  upcomingSchedule: TodayScheduleRow[];
  monthly: MonthlyRow[];
  recentNotifications: RecentNotification[];
}

@Injectable()
export class DashboardService {
  constructor(
    private readonly repo: DashboardRepository,
    private readonly userService: UserService,
    private readonly rmqProducer: RmqProducer,
  ) {}

  // best-effort: the overview still renders when third-service is down or slow
  private async recentNotifications(userId: string): Promise<RecentNotification[]> {
    try {
      const res = await this.rmqProducer.send<
        { data?: RecentNotification[] },
        { userId: string; query: { page: number; limit: number } }
      >('notification.getAll', { userId, query: { page: 1, limit: 5 } }, 5000, 0);
      return Array.isArray(res?.data) ? res.data : [];
    } catch {
      return [];
    }
  }

  private startOfDay(d: Date) {
    const x = new Date(d);
    x.setHours(0, 0, 0, 0);
    return x;
  }

  private endOfDay(d: Date) {
    const x = new Date(d);
    x.setHours(23, 59, 59, 999);
    return x;
  }

  // Monday as the first day of the week
  private startOfWeek(d: Date) {
    const x = this.startOfDay(d);
    const day = (x.getDay() + 6) % 7; // 0 = Monday
    x.setDate(x.getDate() - day);
    return x;
  }

  // `role` is the JWT role the gateway forwards; the DB lookup only runs when a caller omits it
  async getOverview(userId: string, requestedRole?: string | null): Promise<DashboardOverview> {
    if (!userId || !checkUuidValid({ data: userId }))
      throw new BadRequestException(ERROR_MESSAGES.USER_ID_MUST_BE_UUID);

    // The actor's role comes from the users table; a requested role (e.g. a role the caller
    // claims) only overrides it when the actor really is ADMIN.
    const actor = await this.userService.getUserRoleById(userId);
    if (!actor) throw new NotFoundException(ERROR_MESSAGES.USER_NOT_FOUND);
    const actorRole = actor.role ?? 'STUDENT';
    const role = actorRole === 'ADMIN' && requestedRole ? requestedRole : actorRole;
    const isAdmin = role === 'ADMIN';
    const isTutor = role === 'TUTOR';
    const isStudent = role === 'STUDENT';
    const isParent = role === 'PARENT';
    // Số học sinh mới theo tháng là số liệu cấp lớp: chỉ ADMIN/TUTOR được xem.
    const isStaff = isAdmin || isTutor;

    // Phạm vi dữ liệu theo role: ADMIN = toàn hệ thống; TUTOR = lớp mình dạy; STUDENT = lớp đã học;
    // PARENT = lớp của các con.
    const scope = isAdmin
      ? this.repo.allClassScope()
      : isStudent
        ? this.repo.studentClassScope(userId)
        : isParent
          ? this.repo.childClassScope(userId)
          : this.repo.tutorClassScope(userId);
    const tuitionFilter = isStudent
      ? this.repo.ownStudentFilter(userId)
      : isParent
        ? this.repo.childStudentFilter(userId)
        : Prisma.empty;
    const exerciseFilter = this.repo.exerciseFilter(
      isAdmin ? 'ADMIN' : isStudent ? 'STUDENT' : isParent ? 'PARENT' : 'TUTOR',
      userId,
    );
    // Doanh thu chỉ có nghĩa với ADMIN/TUTOR (người thu học phí).
    const showRevenue = isAdmin || isTutor;

    const now = new Date();
    const weekStart = this.startOfWeek(now);
    const weekEnd = this.endOfDay(new Date(weekStart.getTime() + 6 * 86_400_000));
    const dayStart = this.startOfDay(now);
    const dayEnd = this.endOfDay(now);
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
    const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);
    const year = now.getFullYear();

    const [
      classesCount,
      sessionStats,
      todaySchedule,
      upcomingSchedule,
      revenueThisMonth,
      monthlyRevenue,
      monthlySessions,
      monthlyStudents,
      monthlyClasses,
      tuition,
      exercise,
      users,
      childrenCount,
      managedStudents,
      recentNotifications,
    ] = await Promise.all([
      this.repo.countClasses(scope),
      this.repo.getSessionStats(
        scope,
        { from: weekStart, to: weekEnd },
        { from: dayStart, to: dayEnd },
      ),
      this.repo.getSchedule(scope, dayStart, dayEnd),
      this.repo.getUpcomingSchedule(scope, now, 5),
      showRevenue ? this.repo.getRevenue(scope, monthStart, monthEnd) : Promise.resolve(0),
      showRevenue
        ? this.repo.getMonthlyRevenue(scope, year)
        : Promise.resolve(new Map<number, number>()),
      this.repo.getMonthlySessions(scope, year),
      isStaff
        ? this.repo.getNewStudentsByMonth(scope, year)
        : Promise.resolve(new Map<number, number>()),
      this.repo.getNewClassesByMonth(scope, year),
      this.repo.getTuitionSums(scope, tuitionFilter),
      this.repo.getExerciseStats(exerciseFilter),
      isAdmin ? this.repo.getUserStats(monthStart) : Promise.resolve(null),
      isParent ? this.repo.countChildren(userId) : Promise.resolve(0),
      isTutor ? this.repo.countManagedStudents(userId) : Promise.resolve(0),
      this.recentNotifications(userId),
    ]);

    const { OVERDUE: overdue, UNPAID: unpaid } = tuition;
    // Học phí "chưa đóng" của học sinh/phụ huynh gồm cả quá hạn.
    const unpaidTuitionAmount = isStudent || isParent ? unpaid.total + overdue.total : unpaid.total;

    let cumulativeRevenue = 0;
    const monthly: MonthlyRow[] = Array.from({ length: 12 }, (_, i) => {
      const m = i + 1;
      const revenue = monthlyRevenue.get(m) ?? 0;
      cumulativeRevenue += revenue;
      return {
        month: m,
        revenue,
        sessions: monthlySessions.get(m) ?? 0,
        newStudents: monthlyStudents.get(m) ?? 0,
        newClasses: monthlyClasses.get(m) ?? 0,
        cumulativeRevenue,
      };
    });

    // studentsCount: ADMIN = học sinh toàn hệ thống; TUTOR = học sinh được gán cho gia sư;
    // PARENT = số con (đã tính ở childrenCount).
    const studentsCount = isAdmin ? (users?.byRole.STUDENT ?? 0) : isTutor ? managedStudents : 0;

    return {
      role,
      stats: {
        classesCount,
        studentsCount,
        sessionsThisWeek: sessionStats.total,
        sessionsCompletedThisWeek: sessionStats.completed,
        sessionsTodayCompleted: sessionStats.todayCompleted,
        sessionsTodayPending: sessionStats.todayPending,
        revenueThisMonth,
        overdueTuitionCount: overdue.count,
        unpaidTuitionAmount,
        childrenCount,
        assignmentsPending: exercise.pending,
        assignmentsToGrade: exercise.toGrade,
        assignmentsGraded: exercise.graded,
      },
      users,
      todaySchedule,
      upcomingSchedule,
      monthly,
      recentNotifications,
    };
  }
}
