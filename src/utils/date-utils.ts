import { DateTime } from 'luxon';
import type { Shift, MaintenanceWindow, WorkingInterval } from '../types.js';

/** Maximum scheduling horizon: 365 days from any reference point. */
const MAX_HORIZON_MS = 365 * 24 * 60 * 60 * 1000;

const MS_PER_MINUTE = 60_000;

// ── Interval Merging ────────────────────────────────────────────────

/**
 * Merge overlapping or adjacent half-open intervals [start, end).
 * Returns a sorted, non-overlapping array.
 */
export function mergeIntervals(intervals: WorkingInterval[]): WorkingInterval[] {
  if (intervals.length === 0) return [];

  const sorted = [...intervals].sort((a, b) => a.start - b.start);
  const merged: WorkingInterval[] = [{ start: sorted[0].start, end: sorted[0].end }];

  for (let i = 1; i < sorted.length; i++) {
    const current = sorted[i];
    const last = merged[merged.length - 1];

    // Overlapping or adjacent: current.start <= last.end (half-open, so equal means adjacent)
    if (current.start <= last.end) {
      last.end = Math.max(last.end, current.end);
    } else {
      merged.push({ start: current.start, end: current.end });
    }
  }

  return merged;
}

// ── Interval Subtraction ────────────────────────────────────────────

/**
 * Subtract a single half-open interval `sub` from a single half-open interval `base`.
 * Returns 0, 1, or 2 resulting intervals.
 */
function subtractInterval(
  base: WorkingInterval,
  sub: WorkingInterval,
): WorkingInterval[] {
  // No overlap
  if (sub.end <= base.start || sub.start >= base.end) {
    return [{ start: base.start, end: base.end }];
  }

  const result: WorkingInterval[] = [];

  // Left piece: [base.start, sub.start)
  if (sub.start > base.start) {
    result.push({ start: base.start, end: sub.start });
  }

  // Right piece: [sub.end, base.end)
  if (sub.end < base.end) {
    result.push({ start: sub.end, end: base.end });
  }

  return result;
}

/**
 * Subtract all maintenance windows from a list of working intervals.
 * Each maintenance window is subtracted from every remaining interval.
 */
function subtractMaintenanceWindows(
  intervals: WorkingInterval[],
  maintenanceWindows: WorkingInterval[],
): WorkingInterval[] {
  let current = intervals;

  for (const mw of maintenanceWindows) {
    const next: WorkingInterval[] = [];
    for (const interval of current) {
      next.push(...subtractInterval(interval, mw));
    }
    current = next;
  }

  return current;
}

// ── Working Intervals (Calendar Layer) ──────────────────────────────

/**
 * Compute the working intervals for a work center in the range [from, to).
 *
 * Working intervals = shift windows - maintenance windows.
 *
 * Handles night shifts (endHour <= startHour wraps to next day), multiple
 * shifts per day, and arbitrary maintenance windows. All times in UTC epoch ms.
 *
 * Luxon is used only for date manipulation (getting day of week, setting hours).
 */
export function getWorkingIntervals(
  shifts: Shift[],
  maintenanceWindows: MaintenanceWindow[],
  from: number,
  to: number,
): WorkingInterval[] {
  // Parse maintenance windows into epoch ms intervals
  const parsedMaintenance: WorkingInterval[] = maintenanceWindows.map((mw) => ({
    start: DateTime.fromISO(mw.startDate, { zone: 'utc' }).toMillis(),
    end: DateTime.fromISO(mw.endDate, { zone: 'utc' }).toMillis(),
  }));

  // Build a map of dayOfWeek → shifts for fast lookup
  const shiftsByDay = new Map<number, Shift[]>();
  for (const shift of shifts) {
    const existing = shiftsByDay.get(shift.dayOfWeek);
    if (existing) {
      existing.push(shift);
    } else {
      shiftsByDay.set(shift.dayOfWeek, [shift]);
    }
  }

  // Iterate day by day. We need to go a bit before `from` to catch night
  // shifts that started the previous day but extend into the `from` range.
  const rawIntervals: WorkingInterval[] = [];

  // Start one day before `from` to capture previous-day night shifts,
  // and go up to `to` (inclusive day) to capture shifts that start on the last day.
  const startDay = DateTime.fromMillis(from, { zone: 'utc' }).startOf('day').minus({ days: 1 });
  const endDay = DateTime.fromMillis(to, { zone: 'utc' }).startOf('day').plus({ days: 1 });

  let currentDay = startDay;
  while (currentDay <= endDay) {
    // Luxon weekday: 1 (Mon) - 7 (Sun). Spec uses 0 (Sun) - 6 (Sat).
    const luxonWeekday = currentDay.weekday; // 1=Mon ... 7=Sun
    const specDayOfWeek = luxonWeekday === 7 ? 0 : luxonWeekday; // convert to 0=Sun ... 6=Sat

    const dayShifts = shiftsByDay.get(specDayOfWeek);
    if (dayShifts) {
      for (const shift of dayShifts) {
        const shiftStart = currentDay.set({
          hour: shift.startHour,
          minute: 0,
          second: 0,
          millisecond: 0,
        });

        let shiftEnd: DateTime;
        if (shift.endHour <= shift.startHour) {
          // Night shift: wraps to next day
          shiftEnd = currentDay.plus({ days: 1 }).set({
            hour: shift.endHour,
            minute: 0,
            second: 0,
            millisecond: 0,
          });
        } else {
          // Normal day shift
          shiftEnd = currentDay.set({
            hour: shift.endHour,
            minute: 0,
            second: 0,
            millisecond: 0,
          });
        }

        const intervalStart = shiftStart.toMillis();
        const intervalEnd = shiftEnd.toMillis();

        // Only include intervals that overlap with [from, to)
        if (intervalEnd > from && intervalStart < to) {
          rawIntervals.push({
            start: Math.max(intervalStart, from),
            end: Math.min(intervalEnd, to),
          });
        }
      }
    }

    currentDay = currentDay.plus({ days: 1 });
  }

  // Sort and merge in case of overlapping shift definitions
  const mergedShiftIntervals = mergeIntervals(rawIntervals);

  // Subtract maintenance windows
  const workingIntervals = subtractMaintenanceWindows(mergedShiftIntervals, parsedMaintenance);

  // Filter out any zero-width intervals that may result from exact subtraction
  return workingIntervals.filter((iv) => iv.end > iv.start);
}

// ── nextWorkingTime ─────────────────────────────────────────────────

/**
 * If `t` falls within a working interval, return `t`.
 * Otherwise, return the start of the next working interval after `t`.
 *
 * The `workingIntervals` must be sorted and non-overlapping (as returned
 * by `getWorkingIntervals`).
 *
 * Throws if no working interval exists within MAX_HORIZON.
 */
export function nextWorkingTime(
  t: number,
  workingIntervals: WorkingInterval[],
): number {
  for (const interval of workingIntervals) {
    // t is within this interval
    if (t >= interval.start && t < interval.end) {
      return t;
    }
    // t is before this interval — snap to its start
    if (t < interval.start) {
      return interval.start;
    }
    // t is at or past the end of this interval — continue searching
  }

  // No suitable interval found in the provided list
  throw new Error(
    `No working time available: time ${new Date(t).toISOString()} is beyond all provided working intervals. ` +
      `Ensure working intervals cover a sufficient range (MAX_HORIZON = 365 days).`,
  );
}

// ── addWorkingMinutes ───────────────────────────────────────────────

/**
 * Consume `durationMinutes` of working time starting from `startTime`.
 *
 * 1. Snap `startTime` to the next valid working instant via `nextWorkingTime`.
 * 2. Walk through working intervals, consuming available minutes.
 * 3. Return the end time (epoch ms).
 *
 * The `workingIntervals` must be sorted and non-overlapping.
 *
 * Throws if the required working time exceeds MAX_HORIZON.
 */
export function addWorkingMinutes(
  startTime: number,
  durationMinutes: number,
  workingIntervals: WorkingInterval[],
): number {
  if (durationMinutes <= 0) {
    throw new Error(`durationMinutes must be positive, got ${durationMinutes}`);
  }

  // Snap to the first valid working instant
  let cursor = nextWorkingTime(startTime, workingIntervals);
  let remaining = durationMinutes;

  for (const interval of workingIntervals) {
    // Skip intervals that are entirely before the cursor
    if (interval.end <= cursor) {
      continue;
    }

    // If cursor is before this interval, snap forward
    if (cursor < interval.start) {
      cursor = interval.start;
    }

    // Now cursor is within [interval.start, interval.end)
    const availableMs = interval.end - cursor;
    const availableMinutes = availableMs / MS_PER_MINUTE;

    if (remaining <= availableMinutes) {
      // All remaining time fits within this interval
      cursor += remaining * MS_PER_MINUTE;
      return cursor;
    }

    // Consume all available time in this interval and move on
    remaining -= availableMinutes;
    cursor = interval.end;
  }

  // Ran out of working intervals before consuming all minutes
  throw new Error(
    `Cannot schedule ${durationMinutes} working minutes: exhausted all provided working intervals ` +
      `with ${remaining} minutes remaining. Ensure working intervals cover a sufficient range ` +
      `(MAX_HORIZON = 365 days).`,
  );
}

// ── Exports for testing / external use ──────────────────────────────

export { MAX_HORIZON_MS };
