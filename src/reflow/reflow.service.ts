import { DateTime } from 'luxon';
import type {
  WorkOrder,
  WorkCenter,
  WorkingInterval,
  ReflowInput,
  ReflowResult,
  ScheduleChange,
} from '../types.js';
import { validateInputs } from '../utils/validation.js';
import { buildGraph, detectCyclesAndComputeInDegrees } from '../graph/dependency-graph.js';
import { getWorkingIntervals, MAX_HORIZON_MS } from '../utils/date-utils.js';
import { WorkCenterTimelineManager, scheduleOrders } from '../scheduler/scheduler.js';
import { validateSchedule } from './constraint-checker.js';

/**
 * Production schedule reflow service.
 *
 * Orchestrates the full reflow pipeline: validation, dependency analysis,
 * calendar computation, scheduling, post-reflow constraint checking, and
 * output generation.
 */
export class ReflowService {
  /**
   * Reflow a production schedule.
   *
   * Takes a set of work orders, work centers, and manufacturing orders,
   * and produces an updated schedule that respects all hard constraints:
   *   - Dependency ordering (DAG)
   *   - Shift schedules (working intervals)
   *   - Maintenance windows (subtracted from working time)
   *   - No work-center overlaps (single machine per center)
   *   - Maintenance orders are immovable
   *
   * @throws {ValidationError} if inputs fail validation
   * @throws {Error} if a cycle is detected, or the schedule is infeasible
   */
  reflow(input: ReflowInput): ReflowResult {
    const { workOrders, workCenters, manufacturingOrders: _manufacturingOrders } = input;

    // ── Step 1: Validate inputs ─────────────────────────────────────
    validateInputs(workOrders, workCenters);

    // ── Step 2: Build dependency graph ──────────────────────────────
    const dag = buildGraph(workOrders);

    // ── Step 3: Cycle detection + in-degree computation ─────────────
    const { inDegrees, hasCycle, cycleNodeIds } = detectCyclesAndComputeInDegrees(dag);

    if (hasCycle) {
      const cycleLabels = cycleNodeIds.map((id) => {
        const wo = dag.nodes.get(id);
        return wo ? wo.data.workOrderNumber : id;
      });
      throw new Error(
        `Circular dependency detected among work orders: ${cycleLabels.join(', ')}. ` +
          `The schedule cannot be computed until the cycle is resolved.`,
      );
    }

    // ── Step 4: Compute scheduling horizon ──────────────────────────
    // Find earliest start date across all orders as reference point
    let referenceTime = Infinity;
    for (const wo of workOrders) {
      const startMs = DateTime.fromISO(wo.data.startDate, { zone: 'utc' }).toMillis();
      if (startMs < referenceTime) {
        referenceTime = startMs;
      }
    }

    if (!isFinite(referenceTime)) {
      throw new Error('No work orders provided or all start dates are invalid.');
    }

    const horizonEnd = referenceTime + MAX_HORIZON_MS;

    // ── Step 5: Build working intervals cache ───────────────────────
    const wcMap = new Map<string, WorkCenter>();
    for (const wc of workCenters) {
      wcMap.set(wc.docId, wc);
    }

    const workingIntervalsCache = new Map<string, WorkingInterval[]>();
    for (const wc of workCenters) {
      const intervals = getWorkingIntervals(
        wc.data.shifts,
        wc.data.maintenanceWindows,
        referenceTime,
        horizonEnd,
      );
      workingIntervalsCache.set(wc.docId, intervals);
    }

    // ── Step 6: Initialize timelines + place maintenance WOs ────────
    const timelines = new Map<string, WorkCenterTimelineManager>();
    for (const wc of workCenters) {
      timelines.set(wc.docId, new WorkCenterTimelineManager(wc.docId));
    }

    // Place maintenance work orders as fixed, immovable blocks
    for (const wo of workOrders) {
      if (!wo.data.isMaintenance) continue;

      const timeline = timelines.get(wo.data.workCenterId);
      if (!timeline) {
        throw new Error(
          `Maintenance order ${wo.data.workOrderNumber} references ` +
            `non-existent work center ${wo.data.workCenterId}.`,
        );
      }

      const startMs = DateTime.fromISO(wo.data.startDate, { zone: 'utc' }).toMillis();
      const endMs = DateTime.fromISO(wo.data.endDate, { zone: 'utc' }).toMillis();

      timeline.addBlock({
        workOrderId: wo.docId,
        start: startMs,
        end: endMs,
      });
    }

    // ── Step 7: Schedule non-maintenance orders ─────────────────────
    const scheduleResult = scheduleOrders(
      dag,
      inDegrees,
      wcMap,
      timelines,
      workingIntervalsCache,
      referenceTime,
    );

    // Also record maintenance orders in scheduledOrders for constraint checking
    for (const wo of workOrders) {
      if (!wo.data.isMaintenance) continue;
      const startMs = DateTime.fromISO(wo.data.startDate, { zone: 'utc' }).toMillis();
      const endMs = DateTime.fromISO(wo.data.endDate, { zone: 'utc' }).toMillis();
      scheduleResult.scheduledOrders.set(wo.docId, { start: startMs, end: endMs });
    }

    // ── Step 8: Post-reflow constraint validation ───────────────────
    validateSchedule(
      scheduleResult.scheduledOrders,
      workOrders,
      dag,
      scheduleResult.timelines,
      workingIntervalsCache,
    );

    // ── Step 9: Build output ────────────────────────────────────────
    return buildOutput(workOrders, scheduleResult.scheduledOrders, scheduleResult.changes);
  }
}

// ── Output Builder ────────────────────────────────────────────────────

/**
 * Build the ReflowResult from scheduled times and detected changes.
 *
 * Creates deep copies of work orders with updated start/end dates.
 * Maintenance orders retain their original dates.
 */
function buildOutput(
  workOrders: WorkOrder[],
  scheduledOrders: Map<string, { start: number; end: number }>,
  changes: ScheduleChange[],
): ReflowResult {
  const updatedWorkOrders: WorkOrder[] = workOrders.map((wo) => {
    // Deep copy the work order
    const updated: WorkOrder = {
      docId: wo.docId,
      docType: wo.docType,
      data: { ...wo.data, dependsOnWorkOrderIds: [...wo.data.dependsOnWorkOrderIds] },
    };

    // Maintenance orders keep their original dates
    if (wo.data.isMaintenance) {
      return updated;
    }

    // Update start/end dates from scheduled times
    const scheduled = scheduledOrders.get(wo.docId);
    if (scheduled) {
      updated.data.startDate = DateTime.fromMillis(scheduled.start, { zone: 'utc' }).toISO()!;
      updated.data.endDate = DateTime.fromMillis(scheduled.end, { zone: 'utc' }).toISO()!;
    }

    return updated;
  });

  const explanation = buildExplanation(workOrders, changes);

  return { updatedWorkOrders, changes, explanation };
}

/**
 * Build a human-readable explanation of the reflow result.
 */
function buildExplanation(
  workOrders: WorkOrder[],
  changes: ScheduleChange[],
): string {
  const totalOrders = workOrders.filter((wo) => !wo.data.isMaintenance).length;
  const maintenanceCount = workOrders.filter((wo) => wo.data.isMaintenance).length;
  const movedCount = changes.length;

  const lines: string[] = [];

  lines.push(`Reflow complete.`);
  lines.push(
    `Processed ${totalOrders} production order${totalOrders !== 1 ? 's' : ''} ` +
      `and ${maintenanceCount} maintenance order${maintenanceCount !== 1 ? 's' : ''}.`,
  );

  if (movedCount === 0) {
    lines.push('No orders needed rescheduling. The schedule is already valid.');
  } else {
    lines.push(
      `${movedCount} order${movedCount !== 1 ? 's' : ''} ${movedCount !== 1 ? 'were' : 'was'} rescheduled:`,
    );
    lines.push('');

    for (const change of changes) {
      // Look up the work order number from the original list
      const wo = workOrders.find((w) => w.docId === change.workOrderId);
      const label = wo ? wo.data.workOrderNumber : change.workOrderId;

      lines.push(`  - ${label}:`);
      lines.push(`      Start: ${change.oldStartDate} -> ${change.newStartDate}`);
      lines.push(`      End:   ${change.oldEndDate} -> ${change.newEndDate}`);
      lines.push(`      Reason: ${change.reason}`);
    }
  }

  return lines.join('\n');
}
