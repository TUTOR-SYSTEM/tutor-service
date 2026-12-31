/**
 * Day / month / year boundaries in the business time zone (Asia/Ho_Chi_Minh, a fixed UTC+7 with
 * no DST), so they do not depend on the TZ of the process or container.
 */
const OFFSET_MS = 7 * 3_600_000;

/** Calendar parts of an instant as read on a Vietnamese clock (`weekday`: 0 = Monday). */
export function vnParts(at: Date) {
  const local = new Date(at.getTime() + OFFSET_MS);
  return {
    year: local.getUTCFullYear(),
    month: local.getUTCMonth(),
    day: local.getUTCDate(),
    weekday: (local.getUTCDay() + 6) % 7,
  };
}

/** The instant of 00:00 (Vietnam time) on a calendar date; out-of-range values roll over. */
export function vnMidnight(year: number, month: number, day: number): Date {
  return new Date(Date.UTC(year, month, day) - OFFSET_MS);
}

/** 00:00 today, Vietnam time: a due date before this is overdue. */
export function vnToday(now: Date = new Date()): Date {
  const { year, month, day } = vnParts(now);
  return vnMidnight(year, month, day);
}
