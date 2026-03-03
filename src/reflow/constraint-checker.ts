import { DateTime } from 'luxon';
import type { WorkOrder, WorkingInterval, DAG } from '../types.js';
import { WorkCenterTimelineManager } from '../scheduler/scheduler.js';
import { addWorkingMinutes } from '../utils/date-utils.js';

/**
 * Post-reflow validation (defense in depth).
 *
 * Validates the scheduling result against all hard constraints. Throws an
 * Error on the first violation found. Maintenance work orders are exempt
 * from the working-interval check (they may occur outside shift hours).
 *
 * @param scheduledOrders - Map of docId to scheduled {start, end} in epoch ms
 * @param workOrders      - Original work order definitions
 * @param dag             - Dependency graph
 * @param timelines       - Work center timeline managers with all placed blocks
 * @param workingIntervalsCache - Pre-computed working intervals per work center
 */
export function validateSchedule(
  scheduledOrders: Map<string, { start: number; end: number }>,
  workOrders: WorkOrder[],
  dag: DAG,
  timelines: Map<string, WorkCenterTimelineManager>,
  workingIntervalsCache: Map<string, WorkingInterval[]>,
): void {
  const workOrderMap = new Map<string, WorkOrder>();
  for (const wo of workOrders) {
    workOrderMap.set(wo.docId, wo);
  }

  validateNoTimelineOverlaps(timelines);
  validateDependenciesSatisfied(scheduledOrders, dag, workOrderMap);
  validateWorkingIntervalsRespected(scheduledOrders, workOrderMap, workingIntervalsCache);
  validateMaintenanceImmovable(scheduledOrders, workOrderMap);
}

// ── No Timeline Overlaps ──────────────────────────────────────────────

/**
 * For each work center, verify that no two scheduled blocks overlap.
 * Half-open semantics: overlap iff block1.start < block2.end && block1.end > block2.start.
 *
 * Since blocks within each WorkCenterTimelineManager are sorted by start time,
 * we only need to check adjacent pairs.
 */
function validateNoTimelineOverlaps(
  timelines: Map<string, WorkCenterTimelineManager>,
): void {
  for (const [wcId, timeline] of timelines) {
    const blocks = timeline.getBlocks(); // Already sorted by start

    for (let i = 1; i < blocks.length; i++) {
      const prev = blocks[i - 1];
      const curr = blocks[i];

      // Half-open overlap check: prev.end > curr.start means overlap
      if (prev.end > curr.start) {
        throw new Error(
          `Constraint violation: timeline overlap on work center ${wcId}. ` +
            `Order ${prev.workOrderId} [${new Date(prev.start).toISOString()}, ${new Date(prev.end).toISOString()}) ` +
            `overlaps with order ${curr.workOrderId} [${new Date(curr.start).toISOString()}, ${new Date(curr.end).toISOString()}).`,
        );
      }
    }
  }
}

// ── Dependencies Satisfied ────────────────────────────────────────────

/**
 * For every dependency edge parent -> child, verify that parent.end <= child.start.
 * Half-open intervals allow equality (parent finishes exactly when child starts).
 *
 * Only checks edges where both parent and child have been scheduled (maintenance
 * orders that were pre-placed may not be in scheduledOrders, so we look them up
 * from the original work order data as a fallback).
 */
function validateDependenciesSatisfied(
  scheduledOrders: Map<string, { start: number; end: number }>,
  dag: DAG,
  workOrderMap: Map<string, WorkOrder>,
): void {
  for (const [parentId, children] of dag.edges) {
    for (const childId of children) {
      const parentTimes = getScheduledTimes(parentId, scheduledOrders, workOrderMap);
      const childTimes = getScheduledTimes(childId, scheduledOrders, workOrderMap);

      if (!parentTimes || !childTimes) {
        // One of the orders was not scheduled (should not happen in a valid run)
        continue;
      }

      if (parentTimes.end > childTimes.start) {
        const parentWo = workOrderMap.get(parentId);
        const childWo = workOrderMap.get(childId);
        const parentLabel = parentWo?.data.workOrderNumber ?? parentId;
        const childLabel = childWo?.data.workOrderNumber ?? childId;

        throw new Error(
          `Constraint violation: dependency not satisfied. ` +
            `Parent ${parentLabel} ends at ${new Date(parentTimes.end).toISOString()} ` +
            `but child ${childLabel} starts at ${new Date(childTimes.start).toISOString()}. ` +
            `Parent must finish before or exactly when child starts.`,
        );
      }
    }
  }
}

// ── Working Intervals Respected ───────────────────────────────────────

/**
 * For each non-maintenance work order, verify that its schedule is consistent
 * with the calendar layer. Specifically, check that:
 *
 *   addWorkingMinutes(start, totalMinutes, workingIntervals) === end
 *
 * This confirms that the scheduled [start, end) spans exactly `totalMinutes`
 * of working time as defined by the work center's calendar. If they don't
 * match, either the start is outside working hours, the end overflows, or
 * non-working time was incorrectly included.
 */
function validateWorkingIntervalsRespected(
  scheduledOrders: Map<string, { start: number; end: number }>,
  workOrderMap: Map<string, WorkOrder>,
  workingIntervalsCache: Map<string, WorkingInterval[]>,
): void {
  for (const [orderId, times] of scheduledOrders) {
    const wo = workOrderMap.get(orderId);
    if (!wo) continue;

    // Maintenance orders are exempt from the working-interval check
    if (wo.data.isMaintenance) continue;

    const wcId = wo.data.workCenterId;
    const workingIntervals = workingIntervalsCache.get(wcId);
    if (!workingIntervals || workingIntervals.length === 0) {
      throw new Error(
        `Constraint violation: no working intervals for work center ${wcId} ` +
          `while validating order ${wo.data.workOrderNumber}.`,
      );
    }

    const totalMinutes = (wo.data.setupTimeMinutes ?? 0) + wo.data.durationMinutes;
    const expectedEnd = addWorkingMinutes(times.start, totalMinutes, workingIntervals);

    if (expectedEnd !== times.end) {
      throw new Error(
        `Constraint violation: working interval mismatch for order ${wo.data.workOrderNumber} ` +
          `on work center ${wcId}. ` +
          `Scheduled [${new Date(times.start).toISOString()}, ${new Date(times.end).toISOString()}) ` +
          `but addWorkingMinutes(start, ${totalMinutes}) yields ${new Date(expectedEnd).toISOString()}. ` +
          `The schedule is not consistent with the work center's calendar.`,
      );
    }
  }
}

// ── Maintenance Immovable ─────────────────────────────────────────────

/**
 * Maintenance work orders must remain at their original times. Verify that
 * any maintenance order present in scheduledOrders still has its original
 * start/end dates.
 */
function validateMaintenanceImmovable(
  scheduledOrders: Map<string, { start: number; end: number }>,
  workOrderMap: Map<string, WorkOrder>,
): void {
  for (const [orderId, times] of scheduledOrders) {
    const wo = workOrderMap.get(orderId);
    if (!wo || !wo.data.isMaintenance) continue;

    const originalStart = DateTime.fromISO(wo.data.startDate, { zone: 'utc' }).toMillis();
    const originalEnd = DateTime.fromISO(wo.data.endDate, { zone: 'utc' }).toMillis();

    if (times.start !== originalStart || times.end !== originalEnd) {
      throw new Error(
        `Constraint violation: maintenance order ${wo.data.workOrderNumber} was moved. ` +
          `Original: [${wo.data.startDate}, ${wo.data.endDate}). ` +
          `Scheduled: [${new Date(times.start).toISOString()}, ${new Date(times.end).toISOString()}). ` +
          `Maintenance orders are immovable.`,
      );
    }
  }
}

// ── Helpers ───────────────────────────────────────────────────────────

/**
 * Get the scheduled times for a work order, falling back to the original
 * dates from the work order definition (for maintenance orders that may
 * not be in the scheduledOrders map).
 */
function getScheduledTimes(
  orderId: string,
  scheduledOrders: Map<string, { start: number; end: number }>,
  workOrderMap: Map<string, WorkOrder>,
): { start: number; end: number } | null {
  const scheduled = scheduledOrders.get(orderId);
  if (scheduled) return scheduled;

  // Fall back to original dates (for maintenance orders placed on timelines
  // but not tracked in scheduledOrders)
  const wo = workOrderMap.get(orderId);
  if (!wo) return null;

  return {
    start: DateTime.fromISO(wo.data.startDate, { zone: 'utc' }).toMillis(),
    end: DateTime.fromISO(wo.data.endDate, { zone: 'utc' }).toMillis(),
  };
}
