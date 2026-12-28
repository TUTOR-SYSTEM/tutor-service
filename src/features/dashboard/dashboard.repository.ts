import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { vnMidnight, vnToday } from '@packages/helpers/vn-time.helper';
import { PrismaService } from '../../database/prisma.service';

export interface TodayScheduleRow {
  id: string;
  startAt: string;
  endAt: string;
  title: string | null;
  className: string;
  subject: string;
  format: string;
  location: string | null;
}

export interface MonthlyRow {
  month: number; // 1..12
  revenue: number;
  sessions: number;
  newStudents: number;
  newClasses: number;
  cumulativeRevenue: number;
}

/** SQL fragment selecting class ids; embedded as the right side of `IN (...)`. */
export type ClassScope = Prisma.Sql;

type RawScheduleRow = Omit<TodayScheduleRow, 'startAt' | 'endAt'> & {
  startAt: Date | string;
  endAt: Date | string;
};

const toIso = (v: Date | string) => (v instanceof Date ? v.toISOString() : String(v));

const toScheduleRow = (r: RawScheduleRow): TodayScheduleRow => ({
  id: r.id,
  startAt: toIso(r.startAt),
  endAt: toIso(r.endAt),
  title: r.title,
  className: r.className,
  subject: r.subject,
  format: r.format,
  location: r.location,
});

/** [Jan 1, next Jan 1) bounds on a column — lets Postgres use an index, unlike extract(year). */
const yearRange = (column: Prisma.Sql, year: number) =>
  Prisma.sql`${column} >= ${vnMidnight(year, 0, 1)} AND ${column} < ${vnMidnight(year + 1, 0, 1)}`;

/** Month on a Vietnamese clock of a `timestamp` column (stored as UTC). */
const vnMonth = (column: Prisma.Sql) =>
  Prisma.sql`extract(month FROM (${column} AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Ho_Chi_Minh')::int`;

const monthMap = (rows: { month: number; total: number }[]) =>
  new Map(rows.map((r) => [Number(r.month), Number(r.total)]));

// The dashboard is a set of aggregate reports scoped by a class-id subquery, so it stays on
// parameterised raw SQL (every interpolation below is a bound parameter, never string-built).
@Injectable()
export class DashboardRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** Subquery of class ids owned by the tutor (embedded in `IN (...)`, no id round trip). */
  tutorClassScope(userId: string): ClassScope {
    return Prisma.sql`SELECT id FROM classes WHERE tutor_id = ${userId}::uuid`;
  }

  /** Subquery of class ids the student is enrolled in. */
  studentClassScope(userId: string): ClassScope {
    return Prisma.sql`SELECT class_id FROM class_students WHERE student_id = ${userId}::uuid`;
  }

  /** ADMIN: every class in the system. */
  allClassScope(): ClassScope {
    return Prisma.sql`SELECT id FROM classes`;
  }

  /** PARENT: class ids the parent's children are enrolled in. */
  childClassScope(parentId: string): ClassScope {
    return Prisma.sql`SELECT cs.class_id FROM class_students cs
      INNER JOIN users u ON u.id = cs.student_id
      WHERE u.parent_id = ${parentId}::uuid`;
  }

  /** PARENT: sql filter on `student_id` restricting rows to the parent's children. */
  childStudentFilter(parentId: string): Prisma.Sql {
    return Prisma.sql`AND student_id IN (SELECT id FROM users WHERE parent_id = ${parentId}::uuid)`;
  }

  /** STUDENT: sql filter on `student_id` restricting rows to one student. */
  ownStudentFilter(studentId: string): Prisma.Sql {
    return Prisma.sql`AND student_id = ${studentId}::uuid`;
  }

  /** Filter on `exercises` rows for the viewer's role (ADMIN: all, TUTOR: own grading, else student side). */
  exerciseFilter(kind: 'ADMIN' | 'TUTOR' | 'STUDENT' | 'PARENT', userId: string): Prisma.Sql {
    switch (kind) {
      case 'ADMIN':
        return Prisma.sql`TRUE`;
      case 'TUTOR':
        return Prisma.sql`tutor_id = ${userId}::uuid`;
      case 'STUDENT':
        return Prisma.sql`student_id = ${userId}::uuid`;
      case 'PARENT':
        return Prisma.sql`student_id IN (SELECT id FROM users WHERE parent_id = ${userId}::uuid)`;
    }
  }

  async countChildren(parentId: string): Promise<number> {
    const [row] = await this.prisma.$queryRaw<{ total: number }[]>`
      SELECT count(*)::int AS total FROM users WHERE parent_id = ${parentId}::uuid`;
    return Number(row?.total ?? 0);
  }

  /** TUTOR: students assigned to this tutor (`users.tutor_id`), not class enrolment. */
  async countManagedStudents(tutorId: string): Promise<number> {
    const [row] = await this.prisma.$queryRaw<{ total: number }[]>`
      SELECT count(*)::int AS total FROM users
      WHERE tutor_id = ${tutorId}::uuid AND role = 'STUDENT'`;
    return Number(row?.total ?? 0);
  }

  /** ADMIN: user counts by role/active state and new accounts this month. */
  async getUserStats(monthStart: Date): Promise<{
    total: number;
    active: number;
    newThisMonth: number;
    byRole: Record<'ADMIN' | 'TUTOR' | 'STUDENT' | 'PARENT', number>;
  }> {
    const rows = await this.prisma.$queryRaw<{ role: string; total: number; active: number }[]>`
      SELECT role::text AS role, count(*)::int AS total,
             (count(*) FILTER (WHERE is_active IS TRUE))::int AS active
      FROM users GROUP BY role`;
    const [fresh] = await this.prisma.$queryRaw<{ total: number }[]>`
      SELECT count(*)::int AS total FROM users WHERE created_at >= ${monthStart}`;
    const byRole = { ADMIN: 0, TUTOR: 0, STUDENT: 0, PARENT: 0 };
    let total = 0;
    let active = 0;
    for (const r of rows) {
      total += Number(r.total);
      active += Number(r.active);
      if (r.role in byRole) byRole[r.role as keyof typeof byRole] = Number(r.total);
    }
    return { total, active, newThisMonth: Number(fresh?.total ?? 0), byRole };
  }

  /**
   * Assignment counts for a scope filter (ADMIN: none, TUTOR: `tutor_id`, STUDENT/PARENT: student).
   * `toGrade` = submitted and waiting for a grade; `pending` = assigned or sent back for resubmit.
   */
  async getExerciseStats(filter: Prisma.Sql): Promise<{
    pending: number;
    toGrade: number;
    graded: number;
  }> {
    const [row] = await this.prisma.$queryRaw<
      { pending: number; toGrade: number; graded: number }[]
    >`
      SELECT
        (count(*) FILTER (WHERE status IN ('ASSIGNED', 'RESUBMIT')))::int AS "pending",
        (count(*) FILTER (WHERE status IN ('SUBMITTED', 'GRADING')))::int AS "toGrade",
        (count(*) FILTER (WHERE status = 'GRADED'))::int AS "graded"
      FROM exercises WHERE ${filter}`;
    return {
      pending: Number(row?.pending ?? 0),
      toGrade: Number(row?.toGrade ?? 0),
      graded: Number(row?.graded ?? 0),
    };
  }

  async countClasses(scope: ClassScope): Promise<number> {
    const [row] = await this.prisma.$queryRaw<{ total: number }[]>`
      SELECT count(*)::int AS total FROM classes WHERE id IN (${scope})`;
    return Number(row?.total ?? 0);
  }

  /** Distinct students enrolled across the given classes. */
  async countStudents(scope: ClassScope): Promise<number> {
    const [row] = await this.prisma.$queryRaw<{ total: number }[]>`
      SELECT count(DISTINCT student_id)::int AS total
      FROM class_students WHERE class_id IN (${scope})`;
    return Number(row?.total ?? 0);
  }

  /**
   * One scan over the week window: week totals plus today's completed/pending split
   * ("pending" = not finished and not cancelled).
   */
  async getSessionStats(
    scope: ClassScope,
    week: { from: Date; to: Date },
    day: { from: Date; to: Date },
  ): Promise<{ total: number; completed: number; todayCompleted: number; todayPending: number }> {
    const today = Prisma.sql`start_at >= ${day.from} AND start_at <= ${day.to}`;
    const [row] = await this.prisma.$queryRaw<
      {
        total: number;
        completed: number;
        todayCompleted: number;
        todayPending: number;
      }[]
    >`
      SELECT
        count(*)::int AS "total",
        (count(*) FILTER (WHERE status = 'COMPLETED'))::int AS "completed",
        (count(*) FILTER (WHERE status = 'COMPLETED' AND ${today}))::int AS "todayCompleted",
        (count(*) FILTER (WHERE status NOT IN ('COMPLETED', 'CANCELLED') AND ${today}))::int AS "todayPending"
      FROM class_sessions
      WHERE class_id IN (${scope}) AND start_at >= ${week.from} AND start_at <= ${week.to}`;
    return {
      total: Number(row?.total ?? 0),
      completed: Number(row?.completed ?? 0),
      todayCompleted: Number(row?.todayCompleted ?? 0),
      todayPending: Number(row?.todayPending ?? 0),
    };
  }

  /** Sessions scheduled within [from, to], with class info, ordered by start time. */
  async getSchedule(scope: ClassScope, from: Date, to: Date): Promise<TodayScheduleRow[]> {
    const rows = await this.prisma.$queryRaw<RawScheduleRow[]>`
      SELECT s.id, s.start_at AS "startAt", s.end_at AS "endAt", s.title, s.location,
             c.name AS "className", c.subject, c.format::text AS format
      FROM class_sessions s
      INNER JOIN classes c ON c.id = s.class_id
      WHERE s.class_id IN (${scope}) AND s.start_at >= ${from} AND s.start_at <= ${to}
      ORDER BY s.start_at`;
    return rows.map(toScheduleRow);
  }

  /** Next `limit` upcoming sessions (start >= now, not finished), with class info. */
  async getUpcomingSchedule(
    scope: ClassScope,
    after: Date,
    limit: number,
  ): Promise<TodayScheduleRow[]> {
    const rows = await this.prisma.$queryRaw<RawScheduleRow[]>`
      SELECT s.id, s.start_at AS "startAt", s.end_at AS "endAt", s.title, s.location,
             c.name AS "className", c.subject, c.format::text AS format
      FROM class_sessions s
      INNER JOIN classes c ON c.id = s.class_id
      WHERE s.class_id IN (${scope}) AND s.start_at > ${after}
        AND s.status != 'COMPLETED' AND s.status != 'CANCELLED'
      ORDER BY s.start_at
      LIMIT ${limit}`;
    return rows.map(toScheduleRow);
  }

  /** Per-month newly enrolled students (class_students.createdAt) for a year. */
  async getNewStudentsByMonth(scope: ClassScope, year: number): Promise<Map<number, number>> {
    const rows = await this.prisma.$queryRaw<{ month: number; total: number }[]>`
      SELECT ${vnMonth(Prisma.sql`created_at`)} AS month,
             count(DISTINCT student_id)::int AS total
      FROM class_students
      WHERE class_id IN (${scope}) AND ${yearRange(Prisma.sql`created_at`, year)}
      GROUP BY 1`;
    return monthMap(rows);
  }

  /** Per-month newly created classes for a year. */
  async getNewClassesByMonth(scope: ClassScope, year: number): Promise<Map<number, number>> {
    const rows = await this.prisma.$queryRaw<{ month: number; total: number }[]>`
      SELECT ${vnMonth(Prisma.sql`created_at`)} AS month, count(*)::int AS total
      FROM classes
      WHERE id IN (${scope}) AND ${yearRange(Prisma.sql`created_at`, year)}
      GROUP BY 1`;
    return monthMap(rows);
  }

  /** Tuition revenue (PAID) within [from, to] for the given classes. */
  async getRevenue(scope: ClassScope, from: Date, to: Date): Promise<number> {
    const [row] = await this.prisma.$queryRaw<{ total: number }[]>`
      SELECT coalesce(sum(amount), 0)::float8 AS total
      FROM tuitions
      WHERE class_id IN (${scope}) AND status = 'PAID'
        AND paid_date >= ${from} AND paid_date <= ${to}`;
    return Number(row?.total ?? 0);
  }

  /**
   * OVERDUE + UNPAID totals in one grouped query. An UNPAID record past its due date counts as
   * OVERDUE. `scope` null = not limited by class (student / parent views).
   */
  async getTuitionSums(
    scope: ClassScope | null,
    studentFilter: Prisma.Sql = Prisma.empty,
  ): Promise<Record<'OVERDUE' | 'UNPAID', { total: number; count: number }>> {
    const inScope = scope ? Prisma.sql`class_id IN (${scope})` : Prisma.sql`TRUE`;
    const rows = await this.prisma.$queryRaw<{ status: string; total: number; count: number }[]>`
      SELECT CASE WHEN status = 'UNPAID' AND due_date < ${vnToday()} THEN 'OVERDUE'
                  ELSE status::text END AS status,
             coalesce(sum(amount), 0)::float8 AS total, count(*)::int AS count
      FROM tuitions
      WHERE ${inScope} AND status IN ('OVERDUE', 'UNPAID') ${studentFilter}
      GROUP BY 1`;
    const out = { OVERDUE: { total: 0, count: 0 }, UNPAID: { total: 0, count: 0 } };
    for (const r of rows) {
      if (r.status === 'OVERDUE' || r.status === 'UNPAID')
        out[r.status] = { total: Number(r.total), count: Number(r.count) };
    }
    return out;
  }

  /** Per-month PAID revenue for a year. */
  async getMonthlyRevenue(scope: ClassScope, year: number): Promise<Map<number, number>> {
    const rows = await this.prisma.$queryRaw<{ month: number; total: number }[]>`
      SELECT ${vnMonth(Prisma.sql`paid_date`)} AS month,
             coalesce(sum(amount), 0)::float8 AS total
      FROM tuitions
      WHERE class_id IN (${scope}) AND status = 'PAID' AND ${yearRange(Prisma.sql`paid_date`, year)}
      GROUP BY 1`;
    return monthMap(rows);
  }

  /** Per-month session counts for a year. */
  async getMonthlySessions(scope: ClassScope, year: number): Promise<Map<number, number>> {
    const rows = await this.prisma.$queryRaw<{ month: number; total: number }[]>`
      SELECT extract(month FROM start_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::int AS month,
             count(*)::int AS total
      FROM class_sessions
      WHERE class_id IN (${scope}) AND ${yearRange(Prisma.sql`start_at`, year)}
      GROUP BY 1`;
    return monthMap(rows);
  }
}
