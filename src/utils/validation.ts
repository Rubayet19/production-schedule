import { DateTime } from 'luxon';
import type { WorkOrder, WorkCenter } from '../types.js';

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

/** Validate all inputs before scheduling. Throws ValidationError on first issue. */
export function validateInputs(
  workOrders: WorkOrder[],
  workCenters: WorkCenter[],
): void {
  validateNoDuplicateIds(workOrders);
  validateDurations(workOrders);
  validateNoSelfDependencies(workOrders);
  validateDependencyRefsExist(workOrders);
  validateWorkCenterRefsExist(workOrders, workCenters);
  validateDatesParseCorrectly(workOrders);
  validateNoOverlappingMaintenance(workCenters);
}

function validateNoDuplicateIds(workOrders: WorkOrder[]): void {
  const seen = new Set<string>();
  for (const wo of workOrders) {
    if (seen.has(wo.docId)) {
      throw new ValidationError(`Duplicate work order ID: ${wo.docId}`);
    }
    seen.add(wo.docId);
  }
}

function validateDurations(workOrders: WorkOrder[]): void {
  for (const wo of workOrders) {
    if (wo.data.durationMinutes <= 0) {
      throw new ValidationError(
        `Work order ${wo.data.workOrderNumber} has invalid duration: ${wo.data.durationMinutes}`,
      );
    }
  }
}

function validateNoSelfDependencies(workOrders: WorkOrder[]): void {
  for (const wo of workOrders) {
    if (wo.data.dependsOnWorkOrderIds.includes(wo.docId)) {
      throw new ValidationError(
        `Work order ${wo.data.workOrderNumber} depends on itself`,
      );
    }
  }
}

function validateDependencyRefsExist(workOrders: WorkOrder[]): void {
  const ids = new Set(workOrders.map((wo) => wo.docId));
  for (const wo of workOrders) {
    for (const depId of wo.data.dependsOnWorkOrderIds) {
      if (!ids.has(depId)) {
        throw new ValidationError(
          `Work order ${wo.data.workOrderNumber} depends on non-existent order: ${depId}`,
        );
      }
    }
  }
}

function validateWorkCenterRefsExist(
  workOrders: WorkOrder[],
  workCenters: WorkCenter[],
): void {
  const wcIds = new Set(workCenters.map((wc) => wc.docId));
  for (const wo of workOrders) {
    if (!wcIds.has(wo.data.workCenterId)) {
      throw new ValidationError(
        `Work order ${wo.data.workOrderNumber} references non-existent work center: ${wo.data.workCenterId}`,
      );
    }
  }
}

function validateDatesParseCorrectly(workOrders: WorkOrder[]): void {
  for (const wo of workOrders) {
    const start = DateTime.fromISO(wo.data.startDate, { zone: 'utc' });
    const end = DateTime.fromISO(wo.data.endDate, { zone: 'utc' });
    if (!start.isValid) {
      throw new ValidationError(
        `Work order ${wo.data.workOrderNumber} has invalid startDate: ${wo.data.startDate}`,
      );
    }
    if (!end.isValid) {
      throw new ValidationError(
        `Work order ${wo.data.workOrderNumber} has invalid endDate: ${wo.data.endDate}`,
      );
    }
  }
}

function validateNoOverlappingMaintenance(workCenters: WorkCenter[]): void {
  for (const wc of workCenters) {
    const windows = wc.data.maintenanceWindows
      .map((mw) => ({
        start: DateTime.fromISO(mw.startDate, { zone: 'utc' }).toMillis(),
        end: DateTime.fromISO(mw.endDate, { zone: 'utc' }).toMillis(),
      }))
      .sort((a, b) => a.start - b.start);

    for (let i = 1; i < windows.length; i++) {
      if (windows[i].start < windows[i - 1].end) {
        throw new ValidationError(
          `Work center ${wc.data.name} has overlapping maintenance windows`,
        );
      }
    }
  }
}
