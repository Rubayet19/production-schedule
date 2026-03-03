import { DateTime } from 'luxon';
import type {
  WorkOrder,
  WorkCenter,
  WorkingInterval,
  ScheduledBlock,
  ScheduleChange,
  DAG,
} from '../types.js';
import {
  getWorkingIntervals,
  nextWorkingTime,
  addWorkingMinutes,
  MAX_HORIZON_MS,
} from '../utils/date-utils.js';

// ── WorkCenterTimeline ───────────────────────────────────────────────

/**
 * Manages scheduled blocks on a single work center.
 * Blocks are kept sorted by start time for efficient overlap detection.
 */
export class WorkCenterTimelineManager {
  readonly workCenterId: string;
  private blocks: ScheduledBlock[] = [];

  constructor(workCenterId: string) {
    this.workCenterId = workCenterId;
  }

  /** Insert a block, maintaining sorted order by start time. */
  addBlock(block: ScheduledBlock): void {
    // Binary search for insertion point
    let lo = 0;
    let hi = this.blocks.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.blocks[mid].start < block.start) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    this.blocks.splice(lo, 0, block);
  }

  /**
   * Find the first scheduled block that overlaps with [start, end).
   * Half-open interval semantics: overlap iff block.start < end && block.end > start.
   * Returns the overlapping block or null.
   */
  findOverlap(start: number, end: number): ScheduledBlock | null {
    for (const block of this.blocks) {
      if (block.start >= end) break; // All subsequent blocks are after our range
      if (block.end > start) return block; // Overlap found
    }
    return null;
  }

  getBlocks(): ScheduledBlock[] {
    return [...this.blocks];
  }
}

// ── Ready Queue ──────────────────────────────────────────────────────

interface QueueEntry {
  workOrder: WorkOrder;
  effectiveStart: number; // max(earliestPossibleStart, originalStartDate)
  originalStart: number; // originalStartDate in epoch ms
}

/**
 * Priority queue for ready work orders.
 * Priority: (effectiveStart ASC, originalStart ASC, workOrderNumber ASC)
 *
 * Uses a simple sorted array — sufficient for typical manufacturing schedules
 * (hundreds, not millions of orders).
 */
export class ReadyQueue {
  private entries: QueueEntry[] = [];

  push(entry: QueueEntry): void {
    // Binary search for insertion point using priority comparison
    let lo = 0;
    let hi = this.entries.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.compare(this.entries[mid], entry) < 0) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    this.entries.splice(lo, 0, entry);
  }

  pop(): QueueEntry | undefined {
    return this.entries.shift();
  }

  get size(): number {
    return this.entries.length;
  }

  isEmpty(): boolean {
    return this.entries.length === 0;
  }

  /** Deterministic priority: effectiveStart ASC, originalStart ASC, workOrderNumber ASC */
  private compare(a: QueueEntry, b: QueueEntry): number {
    if (a.effectiveStart !== b.effectiveStart) {
      return a.effectiveStart - b.effectiveStart;
    }
    if (a.originalStart !== b.originalStart) {
      return a.originalStart - b.originalStart;
    }
    return a.workOrder.data.workOrderNumber.localeCompare(
      b.workOrder.data.workOrderNumber,
    );
  }
}

// ── Slot Finder ──────────────────────────────────────────────────────

/**
 * Find the earliest valid slot for a work order on a work center.
 *
 * Starting from `earliestStart`, iteratively searches for a contiguous
 * block of `totalMinutes` working time that doesn't overlap with any
 * existing scheduled blocks on the timeline.
 *
 * Returns { start, end } in epoch ms.
 */
export function findEarliestSlot(
  timeline: WorkCenterTimelineManager,
  earliestStart: number,
  totalMinutes: number,
  workingIntervals: WorkingInterval[],
  maxHorizon: number,
): { start: number; end: number } {
  let candidate = nextWorkingTime(earliestStart, workingIntervals);

  for (;;) {
    if (candidate > maxHorizon) {
      throw new Error(
        `Cannot schedule ${totalMinutes} minutes on work center ${timeline.workCenterId}: ` +
          `no available slot found before ${new Date(maxHorizon).toISOString()}. ` +
          `All time may be blocked by maintenance or other orders.`,
      );
    }

    const candidateEnd = addWorkingMinutes(candidate, totalMinutes, workingIntervals);
    const overlap = timeline.findOverlap(candidate, candidateEnd);

    if (!overlap) {
      return { start: candidate, end: candidateEnd };
    }

    // Jump past the overlapping block and snap to working time
    candidate = nextWorkingTime(overlap.end, workingIntervals);
  }
}

// ── Main Scheduling Loop ─────────────────────────────────────────────

export interface ScheduleResult {
  scheduledOrders: Map<string, { start: number; end: number }>;
  changes: ScheduleChange[];
  timelines: Map<string, WorkCenterTimelineManager>;
}

/**
 * Schedule all non-maintenance work orders using ready-queue list scheduling.
 *
 * Maintenance work orders must be pre-placed on timelines before calling this.
 *
 * @param dag - Dependency graph
 * @param inDegrees - Initial in-degrees from Kahn's algorithm (mutable — will be modified)
 * @param workCenters - Work center definitions
 * @param timelines - Pre-initialized timelines (with maintenance blocks placed)
 * @param workingIntervalsCache - Pre-computed working intervals per work center
 * @param referenceTime - Earliest possible scheduling time (epoch ms)
 */
export function scheduleOrders(
  dag: DAG,
  inDegrees: Map<string, number>,
  workCenters: Map<string, WorkCenter>,
  timelines: Map<string, WorkCenterTimelineManager>,
  workingIntervalsCache: Map<string, WorkingInterval[]>,
  referenceTime: number,
): ScheduleResult {
  const maxHorizon = referenceTime + MAX_HORIZON_MS;
  const scheduledOrders = new Map<string, { start: number; end: number }>();
  const changes: ScheduleChange[] = [];

  // Track end times for dependency resolution
  const endTimes = new Map<string, number>();

  // Initialize ready queue with in-degree-0 non-maintenance orders
  const queue = new ReadyQueue();

  for (const [nodeId, wo] of dag.nodes) {
    if (wo.data.isMaintenance) continue; // Skip maintenance — already placed

    const degree = inDegrees.get(nodeId) ?? 0;
    if (degree === 0) {
      const originalStart = DateTime.fromISO(wo.data.startDate, { zone: 'utc' }).toMillis();
      queue.push({
        workOrder: wo,
        effectiveStart: originalStart,
        originalStart,
      });
    }
  }

  while (!queue.isEmpty()) {
    const entry = queue.pop()!;
    const wo = entry.workOrder;
    const wcId = wo.data.workCenterId;

    const timeline = timelines.get(wcId);
    if (!timeline) {
      throw new Error(`No timeline found for work center ${wcId}`);
    }

    const workingIntervals = workingIntervalsCache.get(wcId);
    if (!workingIntervals || workingIntervals.length === 0) {
      throw new Error(
        `No working intervals for work center ${wcId}. ` +
          `Check that shifts are defined and cover the scheduling horizon.`,
      );
    }

    // Compute earliest start: max(originalStartDate, max(dependency end times))
    const originalStartMs = DateTime.fromISO(wo.data.startDate, { zone: 'utc' }).toMillis();
    let earliestStart = originalStartMs;

    const parents = dag.reverseEdges.get(wo.docId);
    if (parents) {
      for (const parentId of parents) {
        const parentEnd = endTimes.get(parentId);
        if (parentEnd !== undefined && parentEnd > earliestStart) {
          earliestStart = parentEnd;
        }
      }
    }

    // Total working minutes including setup time
    const totalMinutes =
      (wo.data.setupTimeMinutes ?? 0) + wo.data.durationMinutes;

    // Find the earliest valid slot
    const slot = findEarliestSlot(
      timeline,
      earliestStart,
      totalMinutes,
      workingIntervals,
      maxHorizon,
    );

    // Place on timeline
    timeline.addBlock({
      workOrderId: wo.docId,
      start: slot.start,
      end: slot.end,
    });

    // Record scheduled times
    scheduledOrders.set(wo.docId, { start: slot.start, end: slot.end });
    endTimes.set(wo.docId, slot.end);

    // Track change if order moved
    const oldStartMs = originalStartMs;
    const oldEndMs = DateTime.fromISO(wo.data.endDate, { zone: 'utc' }).toMillis();

    if (slot.start !== oldStartMs || slot.end !== oldEndMs) {
      // Determine reason
      let reason = 'Rescheduled to resolve conflicts';

      if (parents && parents.size > 0) {
        const latestParent = [...parents].reduce((latest, pid) => {
          const pEnd = endTimes.get(pid) ?? 0;
          return pEnd > latest.end ? { id: pid, end: pEnd } : latest;
        }, { id: '', end: 0 });

        if (latestParent.end > oldStartMs) {
          const parentWo = dag.nodes.get(latestParent.id);
          const parentLabel = parentWo?.data.workOrderNumber ?? latestParent.id;
          reason = `Delayed: dependency ${parentLabel} ends after original start`;
        }
      }

      if (slot.start > earliestStart) {
        reason += '; shifted forward due to work center conflict or maintenance';
      }

      changes.push({
        workOrderId: wo.docId,
        oldStartDate: wo.data.startDate,
        newStartDate: DateTime.fromMillis(slot.start, { zone: 'utc' }).toISO()!,
        oldEndDate: wo.data.endDate,
        newEndDate: DateTime.fromMillis(slot.end, { zone: 'utc' }).toISO()!,
        reason,
      });
    }

    // Update successors' in-degrees and enqueue newly ready ones
    const children = dag.edges.get(wo.docId);
    if (children) {
      for (const childId of children) {
        const childDegree = (inDegrees.get(childId) ?? 1) - 1;
        inDegrees.set(childId, childDegree);

        if (childDegree === 0) {
          const childWo = dag.nodes.get(childId)!;
          if (childWo.data.isMaintenance) continue;

          const childOriginalStart = DateTime.fromISO(
            childWo.data.startDate,
            { zone: 'utc' },
          ).toMillis();

          // Compute effective start from dependency end times
          let childEarliestStart = childOriginalStart;
          const childParents = dag.reverseEdges.get(childId);
          if (childParents) {
            for (const pid of childParents) {
              const pEnd = endTimes.get(pid);
              if (pEnd !== undefined && pEnd > childEarliestStart) {
                childEarliestStart = pEnd;
              }
            }
          }

          queue.push({
            workOrder: childWo,
            effectiveStart: childEarliestStart,
            originalStart: childOriginalStart,
          });
        }
      }
    }
  }

  return { scheduledOrders, changes, timelines };
}
