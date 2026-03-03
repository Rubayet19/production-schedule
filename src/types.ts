// ── Input Types (from spec) ──────────────────────────────────────────

export interface WorkOrder {
  docId: string;
  docType: 'workOrder';
  data: {
    workOrderNumber: string;
    manufacturingOrderId: string;
    workCenterId: string;
    startDate: string; // ISO 8601, UTC
    endDate: string; // ISO 8601, UTC
    durationMinutes: number;
    isMaintenance: boolean;
    dependsOnWorkOrderIds: string[];
    setupTimeMinutes?: number; // optional setup time before production
  };
}

export interface WorkCenter {
  docId: string;
  docType: 'workCenter';
  data: {
    name: string;
    shifts: Shift[];
    maintenanceWindows: MaintenanceWindow[];
  };
}

export interface Shift {
  dayOfWeek: number; // 0-6, Sunday = 0
  startHour: number; // 0-23
  endHour: number; // 0-23
}

export interface MaintenanceWindow {
  startDate: string; // ISO 8601
  endDate: string; // ISO 8601
  reason?: string;
}

export interface ManufacturingOrder {
  docId: string;
  docType: 'manufacturingOrder';
  data: {
    manufacturingOrderNumber: string;
    itemId: string;
    quantity: number;
    dueDate: string;
  };
}

// ── Output Types ─────────────────────────────────────────────────────

export interface ReflowResult {
  updatedWorkOrders: WorkOrder[];
  changes: ScheduleChange[];
  explanation: string;
}

export interface ScheduleChange {
  workOrderId: string;
  oldStartDate: string;
  newStartDate: string;
  oldEndDate: string;
  newEndDate: string;
  reason: string;
}

// ── Internal Types (epoch ms based) ──────────────────────────────────

/** Half-open interval [start, end) in epoch ms */
export interface WorkingInterval {
  start: number;
  end: number;
}

export interface DAG {
  nodes: Map<string, WorkOrder>;
  edges: Map<string, Set<string>>; // parent → children
  reverseEdges: Map<string, Set<string>>; // child → parents
}

export interface WorkCenterTimeline {
  workCenterId: string;
  scheduledBlocks: ScheduledBlock[];
}

export interface ScheduledBlock {
  workOrderId: string;
  start: number; // epoch ms
  end: number; // epoch ms
}

// ── Reflow Input ─────────────────────────────────────────────────────

export interface ReflowInput {
  workOrders: WorkOrder[];
  workCenters: WorkCenter[];
  manufacturingOrders: ManufacturingOrder[];
}
