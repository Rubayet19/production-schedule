import { describe, it, expect } from 'vitest';
import { ReflowService } from '../src/reflow/reflow.service.js';
import type { WorkOrder, WorkCenter, ManufacturingOrder, Shift } from '../src/types.js';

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

function makeWC(
  id: string,
  shifts: Shift[],
  maint: { startDate: string; endDate: string; reason?: string }[] = [],
): WorkCenter {
  return {
    docId: id,
    docType: 'workCenter',
    data: { name: id, shifts, maintenanceWindows: maint },
  };
}

const DEFAULT_MO: ManufacturingOrder[] = [
  {
    docId: 'mo-1',
    docType: 'manufacturingOrder',
    data: {
      manufacturingOrderNumber: 'MO-1',
      itemId: 'item-1',
      quantity: 100,
      dueDate: '2025-02-01T00:00:00.000Z',
    },
  },
];

// ── Tests ────────────────────────────────────────────────────────────

describe('ReflowService', () => {
  const service = new ReflowService();

  // ── 1. Single order, no conflicts — stays at original time ─────

  describe('single order, no conflicts', () => {
    it('should keep an order at its original time when there are no conflicts', () => {
      const wc = makeWC('wc-1', MON_FRI_SHIFTS);
      // Mon 2025-01-06, 08:00-10:00, 120 min
      const wo = makeWO(
        'wo-1',
        'wc-1',
        '2025-01-06T08:00:00.000Z',
        '2025-01-06T10:00:00.000Z',
        120,
      );

      const result = service.reflow({
        workOrders: [wo],
        workCenters: [wc],
        manufacturingOrders: DEFAULT_MO,
      });

      expect(result.changes).toHaveLength(0);
      expect(result.updatedWorkOrders).toHaveLength(1);

      const updated = result.updatedWorkOrders[0];
      expect(updated.data.startDate).toBe('2025-01-06T08:00:00.000Z');
      expect(updated.data.endDate).toBe('2025-01-06T10:00:00.000Z');
      expect(result.explanation).toContain('No orders needed rescheduling');
    });
  });

  // ── 2. Delay Cascade (Scenario 1) ─────────────────────────────

  describe('delay cascade (linear dependency chain)', () => {
    it('should propagate delay through WO-1 -> WO-2 -> WO-3', () => {
      const wc = makeWC('wc-1', MON_FRI_SHIFTS);

      // WO-1 is delayed: now starts Mon 14:00, ends Mon 16:00
      const wo1 = makeWO(
        'wo-1',
        'wc-1',
        '2025-01-06T14:00:00.000Z',
        '2025-01-06T16:00:00.000Z',
        120,
      );
      // WO-2 originally starts Mon 10:00, 120 min, depends on WO-1
      const wo2 = makeWO(
        'wo-2',
        'wc-1',
        '2025-01-06T10:00:00.000Z',
        '2025-01-06T12:00:00.000Z',
        120,
        ['wo-1'],
      );
      // WO-3 originally starts Mon 12:00, 120 min, depends on WO-2
      const wo3 = makeWO(
        'wo-3',
        'wc-1',
        '2025-01-06T12:00:00.000Z',
        '2025-01-06T14:00:00.000Z',
        120,
        ['wo-2'],
      );

      const result = service.reflow({
        workOrders: [wo1, wo2, wo3],
        workCenters: [wc],
        manufacturingOrders: DEFAULT_MO,
      });

      // Find the updated orders by docId
      const updatedWO1 = result.updatedWorkOrders.find((wo) => wo.docId === 'wo-1')!;
      const updatedWO2 = result.updatedWorkOrders.find((wo) => wo.docId === 'wo-2')!;
      const updatedWO3 = result.updatedWorkOrders.find((wo) => wo.docId === 'wo-3')!;

      // WO-1 stays at 14:00-16:00 (its input dates)
      expect(updatedWO1.data.startDate).toBe('2025-01-06T14:00:00.000Z');
      expect(updatedWO1.data.endDate).toBe('2025-01-06T16:00:00.000Z');

      // WO-2 can't start before 16:00 (WO-1 ends) and also on same work center.
      // 16:00 + 60 min = 17:00 (shift end). Resume Tue 08:00, 60 min more -> Tue 09:00.
      expect(updatedWO2.data.startDate).toBe('2025-01-06T16:00:00.000Z');
      expect(updatedWO2.data.endDate).toBe('2025-01-07T09:00:00.000Z');

      // WO-3 can't start before Tue 09:00 (WO-2 ends). 09:00 + 120 min = 11:00.
      expect(updatedWO3.data.startDate).toBe('2025-01-07T09:00:00.000Z');
      expect(updatedWO3.data.endDate).toBe('2025-01-07T11:00:00.000Z');

      // Verify changes were recorded for WO-2 and WO-3
      const changedIds = result.changes.map((c) => c.workOrderId);
      expect(changedIds).toContain('wo-2');
      expect(changedIds).toContain('wo-3');
      expect(changedIds).not.toContain('wo-1'); // WO-1 is already at its stated time
    });
  });

  // ── 3. Shift Boundary (Scenario 2) ────────────────────────────

  describe('shift boundary handling', () => {
    it('should split work across shift boundary (Mon evening to Tue morning)', () => {
      const wc = makeWC('wc-1', MON_FRI_SHIFTS);

      // Order starts Mon 16:00, needs 120 min. Only 60 min left in shift (16:00-17:00).
      // Remaining 60 min should resume Tue 08:00-09:00.
      const wo = makeWO(
        'wo-1',
        'wc-1',
        '2025-01-06T16:00:00.000Z',
        '2025-01-06T18:00:00.000Z', // Original end incorrect (18:00 is outside shift)
        120,
      );

      const result = service.reflow({
        workOrders: [wo],
        workCenters: [wc],
        manufacturingOrders: DEFAULT_MO,
      });

      const updated = result.updatedWorkOrders[0];
      // Starts at Mon 16:00 (within working hours)
      expect(updated.data.startDate).toBe('2025-01-06T16:00:00.000Z');
      // Ends Tue 09:00 (60 min Mon 16-17, 60 min Tue 8-9)
      expect(updated.data.endDate).toBe('2025-01-07T09:00:00.000Z');

      // There should be a change recorded since the end date moved
      expect(result.changes).toHaveLength(1);
      expect(result.changes[0].workOrderId).toBe('wo-1');
    });
  });

  // ── 4. Maintenance Conflict (Scenario 3) ──────────────────────

  describe('maintenance conflict', () => {
    it('should schedule production order to avoid maintenance block on timeline', () => {
      const wc = makeWC('wc-1', MON_FRI_SHIFTS, [
        {
          startDate: '2025-01-06T10:00:00.000Z',
          endDate: '2025-01-06T12:00:00.000Z',
          reason: 'Planned maintenance',
        },
      ]);

      // Maintenance WO blocks 10:00-12:00 on the timeline
      const maintWo = makeWO(
        'maint-1',
        'wc-1',
        '2025-01-06T10:00:00.000Z',
        '2025-01-06T12:00:00.000Z',
        120,
        [],
        { isMaintenance: true },
      );

      // Production order: originally at 09:00, 180 min
      // [09:00, 12:00) would overlap with maintenance [10:00, 12:00)
      const prodWo = makeWO(
        'prod-1',
        'wc-1',
        '2025-01-06T09:00:00.000Z',
        '2025-01-06T12:00:00.000Z',
        180,
      );

      const result = service.reflow({
        workOrders: [maintWo, prodWo],
        workCenters: [wc],
        manufacturingOrders: DEFAULT_MO,
      });

      const updatedProd = result.updatedWorkOrders.find((wo) => wo.docId === 'prod-1')!;

      // Production order cannot start at 09:00 because 180 min = [09:00, 12:00)
      // overlaps with maintenance at [10:00, 12:00).
      // It should be pushed to start at 12:00 (after maintenance ends).
      // Working intervals have maintenance subtracted, so [08:00,10:00) and [12:00,17:00).
      // 12:00 + 180 min = 15:00.
      expect(updatedProd.data.startDate).toBe('2025-01-06T12:00:00.000Z');
      expect(updatedProd.data.endDate).toBe('2025-01-06T15:00:00.000Z');

      // Maintenance order should be unchanged
      const updatedMaint = result.updatedWorkOrders.find((wo) => wo.docId === 'maint-1')!;
      expect(updatedMaint.data.startDate).toBe('2025-01-06T10:00:00.000Z');
      expect(updatedMaint.data.endDate).toBe('2025-01-06T12:00:00.000Z');

      // Change recorded for prod-1
      const prodChange = result.changes.find((c) => c.workOrderId === 'prod-1');
      expect(prodChange).toBeDefined();
    });
  });

  // ── 5. Cross-work-center dependencies ─────────────────────────

  describe('cross-work-center dependencies', () => {
    it('should wait for parent on different work center before starting child', () => {
      const wc1 = makeWC('wc-1', MON_FRI_SHIFTS);
      const wc2 = makeWC('wc-2', MON_FRI_SHIFTS);

      // WO-A on WC-1: Mon 08:00, 240 min (4 hours) -> ends 12:00
      const woA = makeWO(
        'wo-a',
        'wc-1',
        '2025-01-06T08:00:00.000Z',
        '2025-01-06T12:00:00.000Z',
        240,
      );

      // WO-B on WC-2: originally Mon 08:00, 120 min, depends on WO-A
      // Even though WC-2 is free at 08:00, WO-B must wait for WO-A to finish at 12:00
      const woB = makeWO(
        'wo-b',
        'wc-2',
        '2025-01-06T08:00:00.000Z',
        '2025-01-06T10:00:00.000Z',
        120,
        ['wo-a'],
      );

      const result = service.reflow({
        workOrders: [woA, woB],
        workCenters: [wc1, wc2],
        manufacturingOrders: DEFAULT_MO,
      });

      const updatedA = result.updatedWorkOrders.find((wo) => wo.docId === 'wo-a')!;
      const updatedB = result.updatedWorkOrders.find((wo) => wo.docId === 'wo-b')!;

      // WO-A stays at 08:00-12:00
      expect(updatedA.data.startDate).toBe('2025-01-06T08:00:00.000Z');
      expect(updatedA.data.endDate).toBe('2025-01-06T12:00:00.000Z');

      // WO-B must start at or after 12:00 (when WO-A ends)
      // 12:00 + 120 min = 14:00
      expect(updatedB.data.startDate).toBe('2025-01-06T12:00:00.000Z');
      expect(updatedB.data.endDate).toBe('2025-01-06T14:00:00.000Z');

      // WO-B should have a change recorded
      const bChange = result.changes.find((c) => c.workOrderId === 'wo-b');
      expect(bChange).toBeDefined();
      expect(bChange!.reason).toContain('dependency');
    });
  });

  // ── 6. Circular dependency — throws error ─────────────────────

  describe('circular dependency detection', () => {
    it('should throw an error when circular dependencies exist', () => {
      const wc = makeWC('wc-1', MON_FRI_SHIFTS);

      // A depends on C, B depends on A, C depends on B -> cycle: A -> B -> C -> A
      const woA = makeWO(
        'wo-a',
        'wc-1',
        '2025-01-06T08:00:00.000Z',
        '2025-01-06T10:00:00.000Z',
        120,
        ['wo-c'],
      );
      const woB = makeWO(
        'wo-b',
        'wc-1',
        '2025-01-06T10:00:00.000Z',
        '2025-01-06T12:00:00.000Z',
        120,
        ['wo-a'],
      );
      const woC = makeWO(
        'wo-c',
        'wc-1',
        '2025-01-06T12:00:00.000Z',
        '2025-01-06T14:00:00.000Z',
        120,
        ['wo-b'],
      );

      expect(() =>
        service.reflow({
          workOrders: [woA, woB, woC],
          workCenters: [wc],
          manufacturingOrders: DEFAULT_MO,
        }),
      ).toThrow(/[Cc]ircular dependency/);
    });
  });

  // ── 7. Validation error — duplicate IDs ───────────────────────

  describe('validation error: duplicate IDs', () => {
    it('should throw when two work orders have the same docId', () => {
      const wc = makeWC('wc-1', MON_FRI_SHIFTS);

      const wo1 = makeWO(
        'wo-dup',
        'wc-1',
        '2025-01-06T08:00:00.000Z',
        '2025-01-06T10:00:00.000Z',
        120,
      );
      const wo2 = makeWO(
        'wo-dup',
        'wc-1',
        '2025-01-06T10:00:00.000Z',
        '2025-01-06T12:00:00.000Z',
        120,
      );

      expect(() =>
        service.reflow({
          workOrders: [wo1, wo2],
          workCenters: [wc],
          manufacturingOrders: DEFAULT_MO,
        }),
      ).toThrow(/[Dd]uplicate/);
    });
  });

  // ── 8. Setup time handling ────────────────────────────────────

  describe('setup time handling', () => {
    it('should include setup time in total working minutes', () => {
      const wc = makeWC('wc-1', MON_FRI_SHIFTS);

      // 30 min setup + 120 min production = 150 min total
      // Starting Mon 08:00: 08:00 + 150 min = 10:30
      const wo = makeWO(
        'wo-1',
        'wc-1',
        '2025-01-06T08:00:00.000Z',
        '2025-01-06T10:30:00.000Z',
        120,
        [],
        { setupTimeMinutes: 30 },
      );

      const result = service.reflow({
        workOrders: [wo],
        workCenters: [wc],
        manufacturingOrders: DEFAULT_MO,
      });

      const updated = result.updatedWorkOrders[0];
      expect(updated.data.startDate).toBe('2025-01-06T08:00:00.000Z');
      // 30 min setup + 120 min production = 150 min = 2h 30min
      expect(updated.data.endDate).toBe('2025-01-06T10:30:00.000Z');

      // No changes since it already matches
      expect(result.changes).toHaveLength(0);
    });

    it('should account for setup time when order spans shift boundary', () => {
      const wc = makeWC('wc-1', MON_FRI_SHIFTS);

      // 60 min setup + 120 min production = 180 min total
      // Starting Mon 15:00: 120 min Mon (15:00-17:00), then 60 min Tue (08:00-09:00)
      const wo = makeWO(
        'wo-1',
        'wc-1',
        '2025-01-06T15:00:00.000Z',
        '2025-01-06T18:00:00.000Z', // Original end is wrong (outside shift)
        120,
        [],
        { setupTimeMinutes: 60 },
      );

      const result = service.reflow({
        workOrders: [wo],
        workCenters: [wc],
        manufacturingOrders: DEFAULT_MO,
      });

      const updated = result.updatedWorkOrders[0];
      expect(updated.data.startDate).toBe('2025-01-06T15:00:00.000Z');
      // 180 working min: 120 min Mon (15:00-17:00), 60 min Tue (08:00-09:00)
      expect(updated.data.endDate).toBe('2025-01-07T09:00:00.000Z');
    });
  });

  // ── Additional integration scenarios ──────────────────────────

  describe('diamond dependency pattern', () => {
    it('should wait for the slowest parent in a diamond (max end time)', () => {
      const wc1 = makeWC('wc-1', MON_FRI_SHIFTS);
      const wc2 = makeWC('wc-2', MON_FRI_SHIFTS);

      // A (root) -> B (wc-1, 240 min), A -> C (wc-2, 300 min)
      // B + C -> D (wc-1)
      const a = makeWO('A', 'wc-1', '2025-01-06T08:00:00.000Z', '2025-01-06T10:00:00.000Z', 120);
      const b = makeWO('B', 'wc-1', '2025-01-06T10:00:00.000Z', '2025-01-06T14:00:00.000Z', 240, ['A']);
      const c = makeWO('C', 'wc-2', '2025-01-06T10:00:00.000Z', '2025-01-06T15:00:00.000Z', 300, ['A']);
      const d = makeWO('D', 'wc-1', '2025-01-06T14:00:00.000Z', '2025-01-06T16:00:00.000Z', 120, ['B', 'C']);

      const result = service.reflow({
        workOrders: [a, b, c, d],
        workCenters: [wc1, wc2],
        manufacturingOrders: DEFAULT_MO,
      });

      const updatedD = result.updatedWorkOrders.find((wo) => wo.docId === 'D')!;

      // D must wait for max(B.end=14:00, C.end=15:00) = 15:00
      // D on wc-1: B ends at 14:00 so wc-1 is free; D starts at 15:00
      // 15:00 + 120 min = 17:00
      expect(updatedD.data.startDate).toBe('2025-01-06T15:00:00.000Z');
      expect(updatedD.data.endDate).toBe('2025-01-06T17:00:00.000Z');
    });
  });

  describe('explanation output', () => {
    it('should provide a meaningful explanation when changes occur', () => {
      const wc = makeWC('wc-1', MON_FRI_SHIFTS);

      const wo1 = makeWO('wo-1', 'wc-1', '2025-01-06T14:00:00.000Z', '2025-01-06T16:00:00.000Z', 120);
      const wo2 = makeWO('wo-2', 'wc-1', '2025-01-06T10:00:00.000Z', '2025-01-06T12:00:00.000Z', 120, ['wo-1']);

      const result = service.reflow({
        workOrders: [wo1, wo2],
        workCenters: [wc],
        manufacturingOrders: DEFAULT_MO,
      });

      expect(result.explanation).toContain('rescheduled');
      expect(result.changes.length).toBeGreaterThan(0);
    });

    it('should indicate no changes when schedule is already valid', () => {
      const wc = makeWC('wc-1', MON_FRI_SHIFTS);
      const wo = makeWO('wo-1', 'wc-1', '2025-01-06T08:00:00.000Z', '2025-01-06T10:00:00.000Z', 120);

      const result = service.reflow({
        workOrders: [wo],
        workCenters: [wc],
        manufacturingOrders: DEFAULT_MO,
      });

      expect(result.explanation).toContain('No orders needed rescheduling');
    });
  });

  describe('multiple independent orders on same work center', () => {
    it('should deterministically order competing orders and push one forward', () => {
      const wc = makeWC('wc-1', MON_FRI_SHIFTS);

      // Two independent orders both want the same slot at 08:00
      const wo1 = makeWO('wo-a', 'wc-1', '2025-01-06T08:00:00.000Z', '2025-01-06T10:00:00.000Z', 120);
      const wo2 = makeWO('wo-b', 'wc-1', '2025-01-06T08:00:00.000Z', '2025-01-06T10:00:00.000Z', 120);

      const result = service.reflow({
        workOrders: [wo1, wo2],
        workCenters: [wc],
        manufacturingOrders: DEFAULT_MO,
      });

      const updatedA = result.updatedWorkOrders.find((wo) => wo.docId === 'wo-a')!;
      const updatedB = result.updatedWorkOrders.find((wo) => wo.docId === 'wo-b')!;

      // wo-a goes first (alphabetical tiebreak), wo-b gets pushed
      expect(updatedA.data.startDate).toBe('2025-01-06T08:00:00.000Z');
      expect(updatedA.data.endDate).toBe('2025-01-06T10:00:00.000Z');
      expect(updatedB.data.startDate).toBe('2025-01-06T10:00:00.000Z');
      expect(updatedB.data.endDate).toBe('2025-01-06T12:00:00.000Z');
    });
  });
});
