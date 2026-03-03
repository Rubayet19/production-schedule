import { describe, it, expect } from 'vitest';
import { DateTime } from 'luxon';
import {
  WorkCenterTimelineManager,
  ReadyQueue,
  findEarliestSlot,
  scheduleOrders,
} from '../src/scheduler/scheduler.js';
import { buildGraph, detectCyclesAndComputeInDegrees } from '../src/graph/dependency-graph.js';
import { getWorkingIntervals, MAX_HORIZON_MS } from '../src/utils/date-utils.js';
import type { WorkOrder, WorkCenter, WorkingInterval, Shift } from '../src/types.js';

// ── Helpers ──────────────────────────────────────────────────────────

const MON_FRI_SHIFTS: Shift[] = [1, 2, 3, 4, 5].map((d) => ({
  dayOfWeek: d,
  startHour: 8,
  endHour: 17,
}));

function makeWO(
  id: string,
  wcId: string,
  startDate: string,
  endDate: string,
  durationMinutes: number,
  deps: string[] = [],
  opts: { isMaintenance?: boolean; setupTimeMinutes?: number } = {},
): WorkOrder {
  return {
    docId: id,
    docType: 'workOrder',
    data: {
      workOrderNumber: id,
      manufacturingOrderId: 'mo-1',
      workCenterId: wcId,
      startDate,
      endDate,
      durationMinutes,
      isMaintenance: opts.isMaintenance ?? false,
      dependsOnWorkOrderIds: deps,
      setupTimeMinutes: opts.setupTimeMinutes,
    },
  };
}

function makeWC(id: string, shifts: Shift[], maintenanceWindows: { startDate: string; endDate: string; reason?: string }[] = []): WorkCenter {
  return {
    docId: id,
    docType: 'workCenter',
    data: { name: id, shifts, maintenanceWindows },
  };
}

function ms(iso: string): number {
  return DateTime.fromISO(iso, { zone: 'utc' }).toMillis();
}

// ── WorkCenterTimelineManager ────────────────────────────────────────

describe('WorkCenterTimelineManager', () => {
  it('should find no overlap on empty timeline', () => {
    const tm = new WorkCenterTimelineManager('wc-1');
    expect(tm.findOverlap(0, 100)).toBeNull();
  });

  it('should detect overlap with existing block', () => {
    const tm = new WorkCenterTimelineManager('wc-1');
    tm.addBlock({ workOrderId: 'wo-1', start: 100, end: 200 });

    expect(tm.findOverlap(150, 250)).toEqual({ workOrderId: 'wo-1', start: 100, end: 200 });
  });

  it('should allow adjacent blocks (half-open semantics)', () => {
    const tm = new WorkCenterTimelineManager('wc-1');
    tm.addBlock({ workOrderId: 'wo-1', start: 100, end: 200 });

    // [200, 300) is adjacent but NOT overlapping with [100, 200)
    expect(tm.findOverlap(200, 300)).toBeNull();
  });

  it('should maintain sorted order after multiple inserts', () => {
    const tm = new WorkCenterTimelineManager('wc-1');
    tm.addBlock({ workOrderId: 'wo-3', start: 300, end: 400 });
    tm.addBlock({ workOrderId: 'wo-1', start: 100, end: 200 });
    tm.addBlock({ workOrderId: 'wo-2', start: 200, end: 300 });

    const blocks = tm.getBlocks();
    expect(blocks.map((b) => b.workOrderId)).toEqual(['wo-1', 'wo-2', 'wo-3']);
  });

  it('should find the first overlapping block', () => {
    const tm = new WorkCenterTimelineManager('wc-1');
    tm.addBlock({ workOrderId: 'wo-1', start: 100, end: 200 });
    tm.addBlock({ workOrderId: 'wo-2', start: 300, end: 400 });

    // A range overlapping both should return the first
    expect(tm.findOverlap(150, 350)?.workOrderId).toBe('wo-1');
  });
});

// ── ReadyQueue ───────────────────────────────────────────────────────

describe('ReadyQueue', () => {
  it('should pop in priority order: effectiveStart ASC', () => {
    const queue = new ReadyQueue();
    queue.push({
      workOrder: makeWO('wo-b', 'wc-1', '2025-01-06T10:00:00.000Z', '2025-01-06T12:00:00.000Z', 120),
      effectiveStart: ms('2025-01-06T10:00:00.000Z'),
      originalStart: ms('2025-01-06T10:00:00.000Z'),
    });
    queue.push({
      workOrder: makeWO('wo-a', 'wc-1', '2025-01-06T08:00:00.000Z', '2025-01-06T10:00:00.000Z', 120),
      effectiveStart: ms('2025-01-06T08:00:00.000Z'),
      originalStart: ms('2025-01-06T08:00:00.000Z'),
    });

    expect(queue.pop()!.workOrder.docId).toBe('wo-a');
    expect(queue.pop()!.workOrder.docId).toBe('wo-b');
  });

  it('should break ties with originalStart ASC', () => {
    const queue = new ReadyQueue();
    const sameEffective = ms('2025-01-06T10:00:00.000Z');

    queue.push({
      workOrder: makeWO('wo-b', 'wc-1', '2025-01-06T09:00:00.000Z', '2025-01-06T11:00:00.000Z', 120),
      effectiveStart: sameEffective,
      originalStart: ms('2025-01-06T09:00:00.000Z'),
    });
    queue.push({
      workOrder: makeWO('wo-a', 'wc-1', '2025-01-06T08:00:00.000Z', '2025-01-06T10:00:00.000Z', 120),
      effectiveStart: sameEffective,
      originalStart: ms('2025-01-06T08:00:00.000Z'),
    });

    expect(queue.pop()!.workOrder.docId).toBe('wo-a');
    expect(queue.pop()!.workOrder.docId).toBe('wo-b');
  });

  it('should break ties with workOrderNumber ASC', () => {
    const queue = new ReadyQueue();
    const same = ms('2025-01-06T08:00:00.000Z');

    queue.push({
      workOrder: makeWO('wo-c', 'wc-1', '2025-01-06T08:00:00.000Z', '2025-01-06T10:00:00.000Z', 120),
      effectiveStart: same,
      originalStart: same,
    });
    queue.push({
      workOrder: makeWO('wo-a', 'wc-1', '2025-01-06T08:00:00.000Z', '2025-01-06T10:00:00.000Z', 120),
      effectiveStart: same,
      originalStart: same,
    });
    queue.push({
      workOrder: makeWO('wo-b', 'wc-1', '2025-01-06T08:00:00.000Z', '2025-01-06T10:00:00.000Z', 120),
      effectiveStart: same,
      originalStart: same,
    });

    expect(queue.pop()!.workOrder.docId).toBe('wo-a');
    expect(queue.pop()!.workOrder.docId).toBe('wo-b');
    expect(queue.pop()!.workOrder.docId).toBe('wo-c');
  });

  it('should report correct size', () => {
    const queue = new ReadyQueue();
    expect(queue.isEmpty()).toBe(true);
    expect(queue.size).toBe(0);

    queue.push({
      workOrder: makeWO('wo-1', 'wc-1', '2025-01-06T08:00:00.000Z', '2025-01-06T10:00:00.000Z', 120),
      effectiveStart: ms('2025-01-06T08:00:00.000Z'),
      originalStart: ms('2025-01-06T08:00:00.000Z'),
    });

    expect(queue.isEmpty()).toBe(false);
    expect(queue.size).toBe(1);
  });
});

// ── findEarliestSlot ─────────────────────────────────────────────────

describe('findEarliestSlot', () => {
  // Mon 2025-01-06 through Fri 2025-01-10, 8-17 shifts
  const from = ms('2025-01-06T00:00:00.000Z');
  const to = ms('2025-01-11T00:00:00.000Z');
  const intervals = getWorkingIntervals(MON_FRI_SHIFTS, [], from, to);

  it('should find slot at earliest start when timeline is empty', () => {
    const tm = new WorkCenterTimelineManager('wc-1');
    const slot = findEarliestSlot(
      tm,
      ms('2025-01-06T08:00:00.000Z'),
      120,
      intervals,
      to + MAX_HORIZON_MS,
    );

    expect(slot.start).toBe(ms('2025-01-06T08:00:00.000Z'));
    expect(slot.end).toBe(ms('2025-01-06T10:00:00.000Z'));
  });

  it('should jump past existing block', () => {
    const tm = new WorkCenterTimelineManager('wc-1');
    tm.addBlock({
      workOrderId: 'existing',
      start: ms('2025-01-06T08:00:00.000Z'),
      end: ms('2025-01-06T10:00:00.000Z'),
    });

    const slot = findEarliestSlot(
      tm,
      ms('2025-01-06T08:00:00.000Z'),
      60,
      intervals,
      to + MAX_HORIZON_MS,
    );

    // Should start right after existing block ends
    expect(slot.start).toBe(ms('2025-01-06T10:00:00.000Z'));
    expect(slot.end).toBe(ms('2025-01-06T11:00:00.000Z'));
  });

  it('should find slot between two existing blocks', () => {
    const tm = new WorkCenterTimelineManager('wc-1');
    tm.addBlock({
      workOrderId: 'block-1',
      start: ms('2025-01-06T08:00:00.000Z'),
      end: ms('2025-01-06T10:00:00.000Z'),
    });
    tm.addBlock({
      workOrderId: 'block-2',
      start: ms('2025-01-06T12:00:00.000Z'),
      end: ms('2025-01-06T14:00:00.000Z'),
    });

    // 60 min should fit in the gap [10:00, 12:00)
    const slot = findEarliestSlot(
      tm,
      ms('2025-01-06T08:00:00.000Z'),
      60,
      intervals,
      to + MAX_HORIZON_MS,
    );

    expect(slot.start).toBe(ms('2025-01-06T10:00:00.000Z'));
    expect(slot.end).toBe(ms('2025-01-06T11:00:00.000Z'));
  });

  it('should skip to next day when current day is full', () => {
    const tm = new WorkCenterTimelineManager('wc-1');
    tm.addBlock({
      workOrderId: 'full-day',
      start: ms('2025-01-06T08:00:00.000Z'),
      end: ms('2025-01-06T17:00:00.000Z'),
    });

    const slot = findEarliestSlot(
      tm,
      ms('2025-01-06T08:00:00.000Z'),
      60,
      intervals,
      to + MAX_HORIZON_MS,
    );

    expect(slot.start).toBe(ms('2025-01-07T08:00:00.000Z'));
    expect(slot.end).toBe(ms('2025-01-07T09:00:00.000Z'));
  });

  it('should handle iterative retry when slot spans across existing block', () => {
    const tm = new WorkCenterTimelineManager('wc-1');
    tm.addBlock({
      workOrderId: 'block-mid',
      start: ms('2025-01-06T09:00:00.000Z'),
      end: ms('2025-01-06T11:00:00.000Z'),
    });

    // 180 min starting at 08:00 would span [08:00, 11:00) but conflicts with [09:00, 11:00)
    // Should retry at 11:00, getting [11:00, 14:00)
    const slot = findEarliestSlot(
      tm,
      ms('2025-01-06T08:00:00.000Z'),
      180,
      intervals,
      to + MAX_HORIZON_MS,
    );

    expect(slot.start).toBe(ms('2025-01-06T11:00:00.000Z'));
    expect(slot.end).toBe(ms('2025-01-06T14:00:00.000Z'));
  });
});

// ── scheduleOrders (integration) ─────────────────────────────────────

describe('scheduleOrders', () => {
  // Build working intervals for a full month
  const refTime = ms('2025-01-06T00:00:00.000Z');
  const horizon = ms('2025-02-28T00:00:00.000Z');

  function buildContext(workOrders: WorkOrder[], workCenters: WorkCenter[]) {
    const dag = buildGraph(workOrders);
    const { inDegrees } = detectCyclesAndComputeInDegrees(dag);
    const wcMap = new Map(workCenters.map((wc) => [wc.docId, wc]));
    const timelines = new Map<string, WorkCenterTimelineManager>();
    const intervalsCache = new Map<string, WorkingInterval[]>();

    for (const wc of workCenters) {
      timelines.set(wc.docId, new WorkCenterTimelineManager(wc.docId));
      intervalsCache.set(
        wc.docId,
        getWorkingIntervals(wc.data.shifts, wc.data.maintenanceWindows, refTime, horizon),
      );
    }

    // Place maintenance orders on timelines
    for (const wo of workOrders) {
      if (wo.data.isMaintenance) {
        const tm = timelines.get(wo.data.workCenterId)!;
        tm.addBlock({
          workOrderId: wo.docId,
          start: ms(wo.data.startDate),
          end: ms(wo.data.endDate),
        });
      }
    }

    return { dag, inDegrees, wcMap, timelines, intervalsCache };
  }

  it('should schedule a single order at its original time', () => {
    const wc = makeWC('wc-1', MON_FRI_SHIFTS);
    const wo = makeWO('wo-1', 'wc-1', '2025-01-06T08:00:00.000Z', '2025-01-06T10:00:00.000Z', 120);

    const { dag, inDegrees, wcMap, timelines, intervalsCache } = buildContext([wo], [wc]);
    const result = scheduleOrders(dag, inDegrees, wcMap, timelines, intervalsCache, refTime);

    const scheduled = result.scheduledOrders.get('wo-1')!;
    expect(scheduled.start).toBe(ms('2025-01-06T08:00:00.000Z'));
    expect(scheduled.end).toBe(ms('2025-01-06T10:00:00.000Z'));
    expect(result.changes).toHaveLength(0); // No change
  });

  it('should cascade delay through dependency chain', () => {
    const wc = makeWC('wc-1', MON_FRI_SHIFTS);
    // WO-1 → WO-2 → WO-3, each 120 min
    // WO-1 is delayed: now starts at 14:00 instead of 08:00
    const wo1 = makeWO('wo-1', 'wc-1', '2025-01-06T14:00:00.000Z', '2025-01-06T16:00:00.000Z', 120);
    const wo2 = makeWO('wo-2', 'wc-1', '2025-01-06T10:00:00.000Z', '2025-01-06T12:00:00.000Z', 120, ['wo-1']);
    const wo3 = makeWO('wo-3', 'wc-1', '2025-01-06T12:00:00.000Z', '2025-01-06T14:00:00.000Z', 120, ['wo-2']);

    const { dag, inDegrees, wcMap, timelines, intervalsCache } = buildContext([wo1, wo2, wo3], [wc]);
    const result = scheduleOrders(dag, inDegrees, wcMap, timelines, intervalsCache, refTime);

    // WO-1: 14:00-16:00 (as given)
    expect(result.scheduledOrders.get('wo-1')!.start).toBe(ms('2025-01-06T14:00:00.000Z'));
    // WO-2: can't start before WO-1 ends at 16:00, needs 120 min
    // 16:00 + 60 min = 17:00 (shift end), resume next day 08:00 + 60 min = 09:00
    expect(result.scheduledOrders.get('wo-2')!.start).toBe(ms('2025-01-06T16:00:00.000Z'));
    expect(result.scheduledOrders.get('wo-2')!.end).toBe(ms('2025-01-07T09:00:00.000Z'));
    // WO-3: after WO-2 ends at Tue 09:00, 120 min = 09:00-11:00
    expect(result.scheduledOrders.get('wo-3')!.start).toBe(ms('2025-01-07T09:00:00.000Z'));
    expect(result.scheduledOrders.get('wo-3')!.end).toBe(ms('2025-01-07T11:00:00.000Z'));
  });

  it('should respect diamond dependency (wait for all parents)', () => {
    const wc1 = makeWC('wc-1', MON_FRI_SHIFTS);
    const wc2 = makeWC('wc-2', MON_FRI_SHIFTS);

    // A → B (wc-1), A → C (wc-2), B + C → D (wc-1)
    const a = makeWO('A', 'wc-1', '2025-01-06T08:00:00.000Z', '2025-01-06T10:00:00.000Z', 120);
    const b = makeWO('B', 'wc-1', '2025-01-06T10:00:00.000Z', '2025-01-06T14:00:00.000Z', 240, ['A']);
    const c = makeWO('C', 'wc-2', '2025-01-06T10:00:00.000Z', '2025-01-06T15:00:00.000Z', 300, ['A']);
    const d = makeWO('D', 'wc-1', '2025-01-06T14:00:00.000Z', '2025-01-06T16:00:00.000Z', 120, ['B', 'C']);

    const { dag, inDegrees, wcMap, timelines, intervalsCache } = buildContext([a, b, c, d], [wc1, wc2]);
    const result = scheduleOrders(dag, inDegrees, wcMap, timelines, intervalsCache, refTime);

    // A: 08:00-10:00
    expect(result.scheduledOrders.get('A')!.start).toBe(ms('2025-01-06T08:00:00.000Z'));
    // B: 10:00-14:00 on wc-1
    expect(result.scheduledOrders.get('B')!.start).toBe(ms('2025-01-06T10:00:00.000Z'));
    expect(result.scheduledOrders.get('B')!.end).toBe(ms('2025-01-06T14:00:00.000Z'));
    // C: 10:00-15:00 on wc-2
    expect(result.scheduledOrders.get('C')!.start).toBe(ms('2025-01-06T10:00:00.000Z'));
    expect(result.scheduledOrders.get('C')!.end).toBe(ms('2025-01-06T15:00:00.000Z'));
    // D: must wait for max(B.end=14:00, C.end=15:00) = 15:00, on wc-1 (B done at 14:00, so no conflict)
    // 15:00 + 120min = 17:00 (exactly at shift end)
    expect(result.scheduledOrders.get('D')!.start).toBe(ms('2025-01-06T15:00:00.000Z'));
    expect(result.scheduledOrders.get('D')!.end).toBe(ms('2025-01-06T17:00:00.000Z'));
  });

  it('should avoid maintenance blocks on timeline', () => {
    const wc = makeWC('wc-1', MON_FRI_SHIFTS);
    // Maintenance WO blocks 10:00-12:00
    const maint = makeWO(
      'maint-1', 'wc-1',
      '2025-01-06T10:00:00.000Z', '2025-01-06T12:00:00.000Z',
      120, [], { isMaintenance: true },
    );
    // Production order originally at 09:00, 180 min
    const prod = makeWO(
      'prod-1', 'wc-1',
      '2025-01-06T09:00:00.000Z', '2025-01-06T12:00:00.000Z',
      180,
    );

    const { dag, inDegrees, wcMap, timelines, intervalsCache } = buildContext([maint, prod], [wc]);
    const result = scheduleOrders(dag, inDegrees, wcMap, timelines, intervalsCache, refTime);

    const scheduled = result.scheduledOrders.get('prod-1')!;
    // Can't start at 09:00 because [09:00, 12:00) would overlap with maint [10:00, 12:00)
    // So starts at 12:00, ends at 15:00
    expect(scheduled.start).toBe(ms('2025-01-06T12:00:00.000Z'));
    expect(scheduled.end).toBe(ms('2025-01-06T15:00:00.000Z'));
  });

  it('should include setup time in total working minutes', () => {
    const wc = makeWC('wc-1', MON_FRI_SHIFTS);
    const wo = makeWO(
      'wo-1', 'wc-1',
      '2025-01-06T08:00:00.000Z', '2025-01-06T10:30:00.000Z',
      120, [], { setupTimeMinutes: 30 },
    );

    const { dag, inDegrees, wcMap, timelines, intervalsCache } = buildContext([wo], [wc]);
    const result = scheduleOrders(dag, inDegrees, wcMap, timelines, intervalsCache, refTime);

    const scheduled = result.scheduledOrders.get('wo-1')!;
    expect(scheduled.start).toBe(ms('2025-01-06T08:00:00.000Z'));
    // 30 min setup + 120 min production = 150 min = 2.5 hours
    expect(scheduled.end).toBe(ms('2025-01-06T10:30:00.000Z'));
  });

  it('should handle two competing orders on same work center deterministically', () => {
    const wc = makeWC('wc-1', MON_FRI_SHIFTS);
    // Two independent orders at the same time
    const wo1 = makeWO('wo-a', 'wc-1', '2025-01-06T08:00:00.000Z', '2025-01-06T10:00:00.000Z', 120);
    const wo2 = makeWO('wo-b', 'wc-1', '2025-01-06T08:00:00.000Z', '2025-01-06T10:00:00.000Z', 120);

    const { dag, inDegrees, wcMap, timelines, intervalsCache } = buildContext([wo1, wo2], [wc]);
    const result = scheduleOrders(dag, inDegrees, wcMap, timelines, intervalsCache, refTime);

    // wo-a should go first (alphabetical tiebreak), wo-b starts after
    const a = result.scheduledOrders.get('wo-a')!;
    const b = result.scheduledOrders.get('wo-b')!;
    expect(a.start).toBe(ms('2025-01-06T08:00:00.000Z'));
    expect(a.end).toBe(ms('2025-01-06T10:00:00.000Z'));
    expect(b.start).toBe(ms('2025-01-06T10:00:00.000Z'));
    expect(b.end).toBe(ms('2025-01-06T12:00:00.000Z'));
  });
});
