import { describe, it, expect } from 'vitest';
import { DateTime } from 'luxon';
import {
  mergeIntervals,
  getWorkingIntervals,
  nextWorkingTime,
  addWorkingMinutes,
} from '../src/utils/date-utils.js';
import type { Shift, MaintenanceWindow, WorkingInterval } from '../src/types.js';

// ── Helper: epoch ms from ISO string ────────────────────────────────

function ms(iso: string): number {
  return DateTime.fromISO(iso, { zone: 'utc' }).toMillis();
}

// ── Helper: create a shift ──────────────────────────────────────────

function shift(dayOfWeek: number, startHour: number, endHour: number): Shift {
  return { dayOfWeek, startHour, endHour };
}

// ── Helper: create a maintenance window ─────────────────────────────

function maint(startISO: string, endISO: string, reason?: string): MaintenanceWindow {
  return { startDate: startISO, endDate: endISO, reason };
}

// ── Helper: standard Mon-Fri 8:00-17:00 shifts ─────────────────────

function standardWeekdayShifts(): Shift[] {
  // dayOfWeek: 0=Sun, 1=Mon, 2=Tue, 3=Wed, 4=Thu, 5=Fri, 6=Sat
  return [
    shift(1, 8, 17), // Mon
    shift(2, 8, 17), // Tue
    shift(3, 8, 17), // Wed
    shift(4, 8, 17), // Thu
    shift(5, 8, 17), // Fri
  ];
}

// ═════════════════════════════════════════════════════════════════════
// mergeIntervals
// ═════════════════════════════════════════════════════════════════════

describe('mergeIntervals', () => {
  it('should return empty array for empty input', () => {
    expect(mergeIntervals([])).toEqual([]);
  });

  it('should return single interval unchanged', () => {
    const intervals: WorkingInterval[] = [{ start: 100, end: 200 }];
    expect(mergeIntervals(intervals)).toEqual([{ start: 100, end: 200 }]);
  });

  it('should merge overlapping intervals', () => {
    const intervals: WorkingInterval[] = [
      { start: 100, end: 300 },
      { start: 200, end: 400 },
    ];
    expect(mergeIntervals(intervals)).toEqual([{ start: 100, end: 400 }]);
  });

  it('should merge adjacent intervals (end of one equals start of next)', () => {
    const intervals: WorkingInterval[] = [
      { start: 100, end: 200 },
      { start: 200, end: 300 },
    ];
    expect(mergeIntervals(intervals)).toEqual([{ start: 100, end: 300 }]);
  });

  it('should not merge non-overlapping intervals', () => {
    const intervals: WorkingInterval[] = [
      { start: 100, end: 200 },
      { start: 300, end: 400 },
    ];
    expect(mergeIntervals(intervals)).toEqual([
      { start: 100, end: 200 },
      { start: 300, end: 400 },
    ]);
  });

  it('should handle unsorted input', () => {
    const intervals: WorkingInterval[] = [
      { start: 300, end: 400 },
      { start: 100, end: 250 },
      { start: 200, end: 350 },
    ];
    expect(mergeIntervals(intervals)).toEqual([{ start: 100, end: 400 }]);
  });

  it('should merge multiple groups correctly', () => {
    const intervals: WorkingInterval[] = [
      { start: 100, end: 200 },
      { start: 150, end: 250 },
      { start: 400, end: 500 },
      { start: 450, end: 600 },
    ];
    expect(mergeIntervals(intervals)).toEqual([
      { start: 100, end: 250 },
      { start: 400, end: 600 },
    ]);
  });

  it('should handle interval fully contained within another', () => {
    const intervals: WorkingInterval[] = [
      { start: 100, end: 500 },
      { start: 200, end: 300 },
    ];
    expect(mergeIntervals(intervals)).toEqual([{ start: 100, end: 500 }]);
  });
});

// ═════════════════════════════════════════════════════════════════════
// getWorkingIntervals
// ═════════════════════════════════════════════════════════════════════

describe('getWorkingIntervals', () => {
  it('should generate working intervals for standard Mon-Fri 8-17 shifts', () => {
    // 2024-01-08 is a Monday
    const from = ms('2024-01-08T00:00:00Z');
    const to = ms('2024-01-09T00:00:00Z'); // Just Monday

    const intervals = getWorkingIntervals(standardWeekdayShifts(), [], from, to);

    expect(intervals).toEqual([
      { start: ms('2024-01-08T08:00:00Z'), end: ms('2024-01-08T17:00:00Z') },
    ]);
  });

  it('should generate working intervals for a full work week', () => {
    // 2024-01-08 (Mon) to 2024-01-13 (Sat morning) — 5 working days
    const from = ms('2024-01-08T00:00:00Z');
    const to = ms('2024-01-13T00:00:00Z');

    const intervals = getWorkingIntervals(standardWeekdayShifts(), [], from, to);

    expect(intervals).toHaveLength(5);
    expect(intervals[0]).toEqual({
      start: ms('2024-01-08T08:00:00Z'),
      end: ms('2024-01-08T17:00:00Z'),
    });
    expect(intervals[4]).toEqual({
      start: ms('2024-01-12T08:00:00Z'),
      end: ms('2024-01-12T17:00:00Z'),
    });
  });

  it('should return no intervals on a weekend day', () => {
    // 2024-01-13 is a Saturday, 2024-01-14 is a Sunday
    const from = ms('2024-01-13T00:00:00Z');
    const to = ms('2024-01-15T00:00:00Z');

    const intervals = getWorkingIntervals(standardWeekdayShifts(), [], from, to);

    expect(intervals).toHaveLength(0);
  });

  it('should handle night shift wrapping to next day (22:00-06:00)', () => {
    // Night shift on Monday (dayOfWeek=1): 22:00-06:00
    const shifts: Shift[] = [shift(1, 22, 6)];
    // 2024-01-08 is a Monday
    const from = ms('2024-01-08T00:00:00Z');
    const to = ms('2024-01-09T12:00:00Z');

    const intervals = getWorkingIntervals(shifts, [], from, to);

    expect(intervals).toEqual([
      { start: ms('2024-01-08T22:00:00Z'), end: ms('2024-01-09T06:00:00Z') },
    ]);
  });

  it('should handle multiple shifts per day', () => {
    // Two shifts on Monday: morning 6-14, afternoon 14-22
    const shifts: Shift[] = [
      shift(1, 6, 14),
      shift(1, 14, 22),
    ];
    const from = ms('2024-01-08T00:00:00Z');
    const to = ms('2024-01-09T00:00:00Z');

    const intervals = getWorkingIntervals(shifts, [], from, to);

    // Should merge into a single interval since they're adjacent
    expect(intervals).toEqual([
      { start: ms('2024-01-08T06:00:00Z'), end: ms('2024-01-08T22:00:00Z') },
    ]);
  });

  it('should subtract maintenance window that splits a shift', () => {
    // Monday 8-17 shift with maintenance 12-13
    const maintenance: MaintenanceWindow[] = [
      maint('2024-01-08T12:00:00Z', '2024-01-08T13:00:00Z', 'Lunch maintenance'),
    ];
    const from = ms('2024-01-08T00:00:00Z');
    const to = ms('2024-01-09T00:00:00Z');

    const intervals = getWorkingIntervals(standardWeekdayShifts(), maintenance, from, to);

    expect(intervals).toEqual([
      { start: ms('2024-01-08T08:00:00Z'), end: ms('2024-01-08T12:00:00Z') },
      { start: ms('2024-01-08T13:00:00Z'), end: ms('2024-01-08T17:00:00Z') },
    ]);
  });

  it('should subtract maintenance window at start of shift', () => {
    const maintenance: MaintenanceWindow[] = [
      maint('2024-01-08T08:00:00Z', '2024-01-08T10:00:00Z', 'Morning maintenance'),
    ];
    const from = ms('2024-01-08T00:00:00Z');
    const to = ms('2024-01-09T00:00:00Z');

    const intervals = getWorkingIntervals(standardWeekdayShifts(), maintenance, from, to);

    expect(intervals).toEqual([
      { start: ms('2024-01-08T10:00:00Z'), end: ms('2024-01-08T17:00:00Z') },
    ]);
  });

  it('should subtract maintenance window at end of shift', () => {
    const maintenance: MaintenanceWindow[] = [
      maint('2024-01-08T15:00:00Z', '2024-01-08T17:00:00Z', 'End-of-day maintenance'),
    ];
    const from = ms('2024-01-08T00:00:00Z');
    const to = ms('2024-01-09T00:00:00Z');

    const intervals = getWorkingIntervals(standardWeekdayShifts(), maintenance, from, to);

    expect(intervals).toEqual([
      { start: ms('2024-01-08T08:00:00Z'), end: ms('2024-01-08T15:00:00Z') },
    ]);
  });

  it('should handle maintenance window that covers entire shift', () => {
    const maintenance: MaintenanceWindow[] = [
      maint('2024-01-08T07:00:00Z', '2024-01-08T18:00:00Z', 'Full day maintenance'),
    ];
    const from = ms('2024-01-08T00:00:00Z');
    const to = ms('2024-01-09T00:00:00Z');

    const intervals = getWorkingIntervals(standardWeekdayShifts(), maintenance, from, to);

    expect(intervals).toHaveLength(0);
  });

  it('should handle maintenance window spanning multiple days', () => {
    const maintenance: MaintenanceWindow[] = [
      maint('2024-01-08T12:00:00Z', '2024-01-09T12:00:00Z', 'Multi-day maintenance'),
    ];
    const from = ms('2024-01-08T00:00:00Z');
    const to = ms('2024-01-10T00:00:00Z');

    const intervals = getWorkingIntervals(standardWeekdayShifts(), maintenance, from, to);

    expect(intervals).toEqual([
      { start: ms('2024-01-08T08:00:00Z'), end: ms('2024-01-08T12:00:00Z') },
      { start: ms('2024-01-09T12:00:00Z'), end: ms('2024-01-09T17:00:00Z') },
    ]);
  });

  it('should handle maintenance window outside shift hours (no effect)', () => {
    const maintenance: MaintenanceWindow[] = [
      maint('2024-01-08T18:00:00Z', '2024-01-08T20:00:00Z', 'After-hours maintenance'),
    ];
    const from = ms('2024-01-08T00:00:00Z');
    const to = ms('2024-01-09T00:00:00Z');

    const intervals = getWorkingIntervals(standardWeekdayShifts(), maintenance, from, to);

    expect(intervals).toEqual([
      { start: ms('2024-01-08T08:00:00Z'), end: ms('2024-01-08T17:00:00Z') },
    ]);
  });

  it('should clip intervals to the [from, to) range', () => {
    // Start mid-shift
    const from = ms('2024-01-08T10:00:00Z');
    const to = ms('2024-01-08T15:00:00Z');

    const intervals = getWorkingIntervals(standardWeekdayShifts(), [], from, to);

    expect(intervals).toEqual([
      { start: ms('2024-01-08T10:00:00Z'), end: ms('2024-01-08T15:00:00Z') },
    ]);
  });

  it('should handle no shifts defined (empty shifts array)', () => {
    const from = ms('2024-01-08T00:00:00Z');
    const to = ms('2024-01-12T00:00:00Z');

    const intervals = getWorkingIntervals([], [], from, to);

    expect(intervals).toHaveLength(0);
  });

  it('should handle night shift from previous day extending into range', () => {
    // Sunday night shift 22:00-06:00 (dayOfWeek=0)
    const shifts: Shift[] = [shift(0, 22, 6)];
    // 2024-01-07 is a Sunday. The shift starts Sun 22:00 and ends Mon 06:00.
    // Query range starts Monday morning.
    const from = ms('2024-01-08T00:00:00Z');
    const to = ms('2024-01-08T12:00:00Z');

    const intervals = getWorkingIntervals(shifts, [], from, to);

    // Should include the portion of the Sunday night shift that extends into Monday
    expect(intervals).toEqual([
      { start: ms('2024-01-08T00:00:00Z'), end: ms('2024-01-08T06:00:00Z') },
    ]);
  });

  it('should handle multiple maintenance windows on same day', () => {
    const maintenance: MaintenanceWindow[] = [
      maint('2024-01-08T09:00:00Z', '2024-01-08T10:00:00Z', 'Morning check'),
      maint('2024-01-08T14:00:00Z', '2024-01-08T15:00:00Z', 'Afternoon check'),
    ];
    const from = ms('2024-01-08T00:00:00Z');
    const to = ms('2024-01-09T00:00:00Z');

    const intervals = getWorkingIntervals(standardWeekdayShifts(), maintenance, from, to);

    expect(intervals).toEqual([
      { start: ms('2024-01-08T08:00:00Z'), end: ms('2024-01-08T09:00:00Z') },
      { start: ms('2024-01-08T10:00:00Z'), end: ms('2024-01-08T14:00:00Z') },
      { start: ms('2024-01-08T15:00:00Z'), end: ms('2024-01-08T17:00:00Z') },
    ]);
  });
});

// ═════════════════════════════════════════════════════════════════════
// nextWorkingTime
// ═════════════════════════════════════════════════════════════════════

describe('nextWorkingTime', () => {
  // Standard Mon 8-17 working interval for 2024-01-08
  const mondayInterval: WorkingInterval = {
    start: ms('2024-01-08T08:00:00Z'),
    end: ms('2024-01-08T17:00:00Z'),
  };
  const tuesdayInterval: WorkingInterval = {
    start: ms('2024-01-09T08:00:00Z'),
    end: ms('2024-01-09T17:00:00Z'),
  };
  const intervals: WorkingInterval[] = [mondayInterval, tuesdayInterval];

  it('should return same time if within a working interval', () => {
    const t = ms('2024-01-08T10:00:00Z');
    expect(nextWorkingTime(t, intervals)).toBe(t);
  });

  it('should return same time if exactly at interval start', () => {
    const t = ms('2024-01-08T08:00:00Z');
    expect(nextWorkingTime(t, intervals)).toBe(t);
  });

  it('should snap to interval start when before first interval', () => {
    const t = ms('2024-01-08T06:00:00Z');
    expect(nextWorkingTime(t, intervals)).toBe(ms('2024-01-08T08:00:00Z'));
  });

  it('should snap to next interval when between intervals', () => {
    // Between Monday 17:00 and Tuesday 08:00
    const t = ms('2024-01-08T20:00:00Z');
    expect(nextWorkingTime(t, intervals)).toBe(ms('2024-01-09T08:00:00Z'));
  });

  it('should snap to next interval when exactly at end of an interval', () => {
    // Half-open: 17:00 is NOT within [08:00, 17:00)
    const t = ms('2024-01-08T17:00:00Z');
    expect(nextWorkingTime(t, intervals)).toBe(ms('2024-01-09T08:00:00Z'));
  });

  it('should throw when no working interval exists after the given time', () => {
    const t = ms('2024-01-09T17:00:00Z'); // At end of last interval
    expect(() => nextWorkingTime(t, intervals)).toThrow('No working time available');
  });

  it('should throw for empty intervals', () => {
    expect(() => nextWorkingTime(Date.now(), [])).toThrow('No working time available');
  });

  it('should handle time during a maintenance gap between intervals', () => {
    // Shift 8-17 with maintenance 12-13 = two intervals: [8,12) and [13,17)
    const gappedIntervals: WorkingInterval[] = [
      { start: ms('2024-01-08T08:00:00Z'), end: ms('2024-01-08T12:00:00Z') },
      { start: ms('2024-01-08T13:00:00Z'), end: ms('2024-01-08T17:00:00Z') },
    ];

    const t = ms('2024-01-08T12:30:00Z');
    expect(nextWorkingTime(t, gappedIntervals)).toBe(ms('2024-01-08T13:00:00Z'));
  });
});

// ═════════════════════════════════════════════════════════════════════
// addWorkingMinutes
// ═════════════════════════════════════════════════════════════════════

describe('addWorkingMinutes', () => {
  it('should compute end time within a single shift', () => {
    const intervals: WorkingInterval[] = [
      { start: ms('2024-01-08T08:00:00Z'), end: ms('2024-01-08T17:00:00Z') },
    ];

    // Start at 8:00, 120 minutes = end at 10:00
    const result = addWorkingMinutes(ms('2024-01-08T08:00:00Z'), 120, intervals);
    expect(result).toBe(ms('2024-01-08T10:00:00Z'));
  });

  it('should span across multiple shifts (overnight)', () => {
    const intervals: WorkingInterval[] = [
      { start: ms('2024-01-08T08:00:00Z'), end: ms('2024-01-08T17:00:00Z') }, // Mon
      { start: ms('2024-01-09T08:00:00Z'), end: ms('2024-01-09T17:00:00Z') }, // Tue
    ];

    // Start at 16:00 Mon (1 hour left in shift), need 120 min
    // 60 min Mon 16:00-17:00, then 60 min Tue 08:00-09:00
    const result = addWorkingMinutes(ms('2024-01-08T16:00:00Z'), 120, intervals);
    expect(result).toBe(ms('2024-01-09T09:00:00Z'));
  });

  it('should span across a weekend (Fri afternoon to Mon morning)', () => {
    // Fri and Mon shifts
    const intervals: WorkingInterval[] = [
      { start: ms('2024-01-12T08:00:00Z'), end: ms('2024-01-12T17:00:00Z') }, // Fri
      { start: ms('2024-01-15T08:00:00Z'), end: ms('2024-01-15T17:00:00Z') }, // Mon
    ];

    // Start Fri at 16:00 (1 hour left), need 120 min
    // 60 min Fri 16:00-17:00, skip Sat/Sun, 60 min Mon 08:00-09:00
    const result = addWorkingMinutes(ms('2024-01-12T16:00:00Z'), 120, intervals);
    expect(result).toBe(ms('2024-01-15T09:00:00Z'));
  });

  it('should handle exact shift boundary (duration equals remaining time)', () => {
    const intervals: WorkingInterval[] = [
      { start: ms('2024-01-08T08:00:00Z'), end: ms('2024-01-08T17:00:00Z') },
    ];

    // Start at 8:00, 540 minutes = 9 hours = exactly the full shift
    const result = addWorkingMinutes(ms('2024-01-08T08:00:00Z'), 540, intervals);
    expect(result).toBe(ms('2024-01-08T17:00:00Z'));
  });

  it('should handle order that fills exactly one full shift', () => {
    const intervals: WorkingInterval[] = [
      { start: ms('2024-01-08T08:00:00Z'), end: ms('2024-01-08T17:00:00Z') },
      { start: ms('2024-01-09T08:00:00Z'), end: ms('2024-01-09T17:00:00Z') },
    ];

    // 540 min = exactly one 9-hour shift
    const result = addWorkingMinutes(ms('2024-01-08T08:00:00Z'), 540, intervals);
    expect(result).toBe(ms('2024-01-08T17:00:00Z'));
  });

  it('should snap start time to working time if outside working hours', () => {
    const intervals: WorkingInterval[] = [
      { start: ms('2024-01-08T08:00:00Z'), end: ms('2024-01-08T17:00:00Z') },
    ];

    // Start at 6:00 (before shift), 60 minutes → should start at 8:00, end at 9:00
    const result = addWorkingMinutes(ms('2024-01-08T06:00:00Z'), 60, intervals);
    expect(result).toBe(ms('2024-01-08T09:00:00Z'));
  });

  it('should handle maintenance gap (split shift)', () => {
    // Shift 8-17 with maintenance 12-13 → two intervals
    const intervals: WorkingInterval[] = [
      { start: ms('2024-01-08T08:00:00Z'), end: ms('2024-01-08T12:00:00Z') },
      { start: ms('2024-01-08T13:00:00Z'), end: ms('2024-01-08T17:00:00Z') },
    ];

    // Start at 11:00, need 120 min
    // 60 min: 11:00-12:00, gap 12:00-13:00, 60 min: 13:00-14:00
    const result = addWorkingMinutes(ms('2024-01-08T11:00:00Z'), 120, intervals);
    expect(result).toBe(ms('2024-01-08T14:00:00Z'));
  });

  it('should throw for zero duration', () => {
    const intervals: WorkingInterval[] = [
      { start: ms('2024-01-08T08:00:00Z'), end: ms('2024-01-08T17:00:00Z') },
    ];
    expect(() => addWorkingMinutes(ms('2024-01-08T08:00:00Z'), 0, intervals)).toThrow(
      'durationMinutes must be positive',
    );
  });

  it('should throw for negative duration', () => {
    const intervals: WorkingInterval[] = [
      { start: ms('2024-01-08T08:00:00Z'), end: ms('2024-01-08T17:00:00Z') },
    ];
    expect(() => addWorkingMinutes(ms('2024-01-08T08:00:00Z'), -10, intervals)).toThrow(
      'durationMinutes must be positive',
    );
  });

  it('should throw when not enough working time in provided intervals', () => {
    const intervals: WorkingInterval[] = [
      { start: ms('2024-01-08T08:00:00Z'), end: ms('2024-01-08T17:00:00Z') },
    ];

    // Need 600 min (10 hours) but only 540 min (9 hours) available
    expect(() => addWorkingMinutes(ms('2024-01-08T08:00:00Z'), 600, intervals)).toThrow(
      'Cannot schedule',
    );
  });

  it('should handle start time exactly at interval end (snaps to next)', () => {
    const intervals: WorkingInterval[] = [
      { start: ms('2024-01-08T08:00:00Z'), end: ms('2024-01-08T17:00:00Z') },
      { start: ms('2024-01-09T08:00:00Z'), end: ms('2024-01-09T17:00:00Z') },
    ];

    // Start at end of Mon shift → should snap to Tue 08:00
    const result = addWorkingMinutes(ms('2024-01-08T17:00:00Z'), 60, intervals);
    expect(result).toBe(ms('2024-01-09T09:00:00Z'));
  });

  it('should handle 1-minute work at end of shift', () => {
    const intervals: WorkingInterval[] = [
      { start: ms('2024-01-08T08:00:00Z'), end: ms('2024-01-08T17:00:00Z') },
      { start: ms('2024-01-09T08:00:00Z'), end: ms('2024-01-09T17:00:00Z') },
    ];

    // Start at 16:59, need 2 min
    // 1 min: 16:59-17:00, then 1 min: next day 08:00-08:01
    const result = addWorkingMinutes(ms('2024-01-08T16:59:00Z'), 2, intervals);
    expect(result).toBe(ms('2024-01-09T08:01:00Z'));
  });
});

// ═════════════════════════════════════════════════════════════════════
// Integration: getWorkingIntervals + addWorkingMinutes
// ═════════════════════════════════════════════════════════════════════

describe('getWorkingIntervals + addWorkingMinutes integration', () => {
  it('should schedule 120 min starting at 4 PM with shift ending at 5 PM', () => {
    // Scenario 2 from the spec: needs 120 min, starts at 4 PM, shift ends at 5 PM
    // Should work 60 min Mon 4-5 PM → pause → resume Tue 8 AM → finish 9 AM
    const from = ms('2024-01-08T00:00:00Z');
    const to = ms('2024-01-10T00:00:00Z');

    const intervals = getWorkingIntervals(standardWeekdayShifts(), [], from, to);
    const result = addWorkingMinutes(ms('2024-01-08T16:00:00Z'), 120, intervals);

    expect(result).toBe(ms('2024-01-09T09:00:00Z'));
  });

  it('should handle maintenance window during scheduled work', () => {
    const maintenance: MaintenanceWindow[] = [
      maint('2024-01-08T12:00:00Z', '2024-01-08T13:00:00Z', 'Lunch maintenance'),
    ];
    const from = ms('2024-01-08T00:00:00Z');
    const to = ms('2024-01-09T00:00:00Z');

    const intervals = getWorkingIntervals(standardWeekdayShifts(), maintenance, from, to);

    // Start at 11:00, need 180 min (3 hours)
    // 60 min: 11:00-12:00, gap 12:00-13:00, 120 min: 13:00-15:00
    const result = addWorkingMinutes(ms('2024-01-08T11:00:00Z'), 180, intervals);
    expect(result).toBe(ms('2024-01-08T15:00:00Z'));
  });

  it('should span across a weekend with standard shifts', () => {
    // 2024-01-08 (Mon) through 2024-01-15 (Mon)
    const from = ms('2024-01-08T00:00:00Z');
    const to = ms('2024-01-16T00:00:00Z');

    const intervals = getWorkingIntervals(standardWeekdayShifts(), [], from, to);

    // Start Fri 12 Jan at 15:00, need 180 min (3 hours)
    // 120 min Fri 15:00-17:00, skip Sat/Sun, 60 min Mon 08:00-09:00
    const result = addWorkingMinutes(ms('2024-01-12T15:00:00Z'), 180, intervals);
    expect(result).toBe(ms('2024-01-15T09:00:00Z'));
  });

  it('should handle night shift schedule', () => {
    // Night shifts Mon-Fri: 22:00-06:00
    const nightShifts: Shift[] = [
      shift(1, 22, 6), // Mon night
      shift(2, 22, 6), // Tue night
      shift(3, 22, 6), // Wed night
      shift(4, 22, 6), // Thu night
      shift(5, 22, 6), // Fri night
    ];

    // 2024-01-08 (Mon) through 2024-01-11 (Thu)
    const from = ms('2024-01-08T00:00:00Z');
    const to = ms('2024-01-11T12:00:00Z');

    const intervals = getWorkingIntervals(nightShifts, [], from, to);

    // Mon 22:00 → Tue 06:00 (8 hours)
    // Tue 22:00 → Wed 06:00 (8 hours)
    // Wed 22:00 → Thu 06:00 (8 hours)
    expect(intervals).toHaveLength(3);

    // Start Mon 22:00, need 600 min (10 hours)
    // 480 min: Mon 22:00 → Tue 06:00 (8 hrs)
    // 120 min: Tue 22:00 → Wed 00:00 (2 hrs)
    const result = addWorkingMinutes(ms('2024-01-08T22:00:00Z'), 600, intervals);
    expect(result).toBe(ms('2024-01-10T00:00:00Z'));
  });
});
