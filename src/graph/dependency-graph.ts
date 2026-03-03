import type { WorkOrder, DAG } from '../types.js';

/**
 * Build a directed acyclic graph (DAG) from work orders.
 *
 * Each work order becomes a node keyed by its docId. Edges go from parent to
 * child (i.e. if order B depends on order A, there is an edge A -> B).
 * Duplicate dependency IDs within a single order are silently deduplicated.
 */
export function buildGraph(workOrders: WorkOrder[]): DAG {
  const nodes = new Map<string, WorkOrder>();
  const edges = new Map<string, Set<string>>();
  const reverseEdges = new Map<string, Set<string>>();

  // Register every work order as a node and initialise its edge sets.
  for (const wo of workOrders) {
    const id = wo.docId;
    nodes.set(id, wo);
    if (!edges.has(id)) {
      edges.set(id, new Set<string>());
    }
    if (!reverseEdges.has(id)) {
      reverseEdges.set(id, new Set<string>());
    }
  }

  // Build forward and reverse adjacency lists from dependsOnWorkOrderIds.
  for (const wo of workOrders) {
    const childId = wo.docId;

    // Deduplicate dependency IDs using a Set.
    const uniqueDeps = new Set(wo.data.dependsOnWorkOrderIds);

    for (const parentId of uniqueDeps) {
      // Only create edges to nodes that exist in the graph.
      // (Missing-ref validation is handled upstream in validation.ts.)
      if (!nodes.has(parentId)) {
        continue;
      }

      // Forward edge: parent -> child
      edges.get(parentId)!.add(childId);

      // Reverse edge: child -> parent
      reverseEdges.get(childId)!.add(parentId);
    }
  }

  return { nodes, edges, reverseEdges };
}

/**
 * Detect cycles and compute in-degrees using Kahn's algorithm.
 *
 * Returns:
 *  - inDegrees: Map from node id to its in-degree (after processing, zero for
 *    all nodes in a DAG; >0 for nodes involved in a cycle).
 *  - hasCycle: true if the graph contains at least one cycle.
 *  - cycleNodeIds: the IDs of nodes that could not be processed (they are part
 *    of or downstream of a cycle).
 */
export function detectCyclesAndComputeInDegrees(dag: DAG): {
  inDegrees: Map<string, number>;
  hasCycle: boolean;
  cycleNodeIds: string[];
} {
  // Compute initial in-degrees from reverse edges.
  const inDegrees = new Map<string, number>();
  for (const nodeId of dag.nodes.keys()) {
    const parents = dag.reverseEdges.get(nodeId);
    inDegrees.set(nodeId, parents ? parents.size : 0);
  }

  // Work on a copy for Kahn's processing so we can return initial in-degrees
  const workingDegrees = new Map(inDegrees);

  // Seed the queue with all nodes that have in-degree 0.
  const queue: string[] = [];
  for (const [nodeId, degree] of workingDegrees) {
    if (degree === 0) {
      queue.push(nodeId);
    }
  }

  let processedCount = 0;

  // BFS: process each zero-in-degree node, decrement successors.
  while (queue.length > 0) {
    const current = queue.shift()!;
    processedCount++;

    const children = dag.edges.get(current);
    if (!children) continue;

    for (const childId of children) {
      const newDegree = workingDegrees.get(childId)! - 1;
      workingDegrees.set(childId, newDegree);
      if (newDegree === 0) {
        queue.push(childId);
      }
    }
  }

  const hasCycle = processedCount < dag.nodes.size;

  // Collect nodes still with in-degree > 0 — these are in or downstream of a cycle.
  const cycleNodeIds: string[] = [];
  if (hasCycle) {
    for (const [nodeId, degree] of workingDegrees) {
      if (degree > 0) {
        cycleNodeIds.push(nodeId);
      }
    }
  }

  return { inDegrees, hasCycle, cycleNodeIds };
}
