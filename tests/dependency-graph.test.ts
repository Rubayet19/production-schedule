import { describe, it, expect } from 'vitest';
import { buildGraph, detectCyclesAndComputeInDegrees } from '../src/graph/dependency-graph.js';
import type { WorkOrder } from '../src/types.js';

/** Create a minimal WorkOrder stub for graph testing. */
function makeWO(id: string, deps: string[] = []): WorkOrder {
  return {
    docId: id,
    docType: 'workOrder',
    data: {
      workOrderNumber: id,
      manufacturingOrderId: 'mo-1',
      workCenterId: 'wc-1',
      startDate: '2025-01-06T08:00:00.000Z',
      endDate: '2025-01-06T10:00:00.000Z',
      durationMinutes: 120,
      isMaintenance: false,
      dependsOnWorkOrderIds: deps,
    },
  };
}

// ── buildGraph ──────────────────────────────────────────────────────────

describe('buildGraph', () => {
  it('should handle a single order with no dependencies', () => {
    const dag = buildGraph([makeWO('A')]);

    expect(dag.nodes.size).toBe(1);
    expect(dag.nodes.has('A')).toBe(true);
    expect(dag.edges.get('A')!.size).toBe(0);
    expect(dag.reverseEdges.get('A')!.size).toBe(0);
  });

  it('should build a linear chain A -> B -> C', () => {
    const dag = buildGraph([
      makeWO('A'),
      makeWO('B', ['A']),
      makeWO('C', ['B']),
    ]);

    expect(dag.nodes.size).toBe(3);

    // Forward edges: A->B, B->C
    expect(dag.edges.get('A')).toEqual(new Set(['B']));
    expect(dag.edges.get('B')).toEqual(new Set(['C']));
    expect(dag.edges.get('C')!.size).toBe(0);

    // Reverse edges: B<-A, C<-B
    expect(dag.reverseEdges.get('A')!.size).toBe(0);
    expect(dag.reverseEdges.get('B')).toEqual(new Set(['A']));
    expect(dag.reverseEdges.get('C')).toEqual(new Set(['B']));
  });

  it('should build a diamond pattern A -> B, A -> C, B -> D, C -> D', () => {
    const dag = buildGraph([
      makeWO('A'),
      makeWO('B', ['A']),
      makeWO('C', ['A']),
      makeWO('D', ['B', 'C']),
    ]);

    expect(dag.nodes.size).toBe(4);

    // A fans out to B and C
    expect(dag.edges.get('A')).toEqual(new Set(['B', 'C']));
    // B and C converge on D
    expect(dag.edges.get('B')).toEqual(new Set(['D']));
    expect(dag.edges.get('C')).toEqual(new Set(['D']));
    expect(dag.edges.get('D')!.size).toBe(0);

    // D depends on both B and C
    expect(dag.reverseEdges.get('D')).toEqual(new Set(['B', 'C']));
  });

  it('should build a fan-out pattern A -> B, A -> C, A -> D, A -> E', () => {
    const dag = buildGraph([
      makeWO('A'),
      makeWO('B', ['A']),
      makeWO('C', ['A']),
      makeWO('D', ['A']),
      makeWO('E', ['A']),
    ]);

    expect(dag.edges.get('A')).toEqual(new Set(['B', 'C', 'D', 'E']));
    expect(dag.reverseEdges.get('B')).toEqual(new Set(['A']));
    expect(dag.reverseEdges.get('C')).toEqual(new Set(['A']));
    expect(dag.reverseEdges.get('D')).toEqual(new Set(['A']));
    expect(dag.reverseEdges.get('E')).toEqual(new Set(['A']));
  });

  it('should build a fan-in pattern A, B, C, D -> E', () => {
    const dag = buildGraph([
      makeWO('A'),
      makeWO('B'),
      makeWO('C'),
      makeWO('D'),
      makeWO('E', ['A', 'B', 'C', 'D']),
    ]);

    expect(dag.reverseEdges.get('E')).toEqual(new Set(['A', 'B', 'C', 'D']));
    expect(dag.edges.get('A')).toEqual(new Set(['E']));
    expect(dag.edges.get('B')).toEqual(new Set(['E']));
    expect(dag.edges.get('C')).toEqual(new Set(['E']));
    expect(dag.edges.get('D')).toEqual(new Set(['E']));
  });

  it('should deduplicate dependency IDs silently', () => {
    const dag = buildGraph([
      makeWO('A'),
      makeWO('B', ['A', 'A', 'A']),
    ]);

    // Despite three 'A' entries, only one edge should exist
    expect(dag.edges.get('A')).toEqual(new Set(['B']));
    expect(dag.reverseEdges.get('B')).toEqual(new Set(['A']));
  });

  it('should ignore dependency references to nodes not in the graph', () => {
    const dag = buildGraph([
      makeWO('A', ['NONEXISTENT']),
      makeWO('B', ['A']),
    ]);

    // A has no incoming edges (NONEXISTENT is not a node)
    expect(dag.reverseEdges.get('A')!.size).toBe(0);
    // B depends on A normally
    expect(dag.reverseEdges.get('B')).toEqual(new Set(['A']));
    expect(dag.edges.get('A')).toEqual(new Set(['B']));
  });

  it('should handle an empty work order list', () => {
    const dag = buildGraph([]);

    expect(dag.nodes.size).toBe(0);
    expect(dag.edges.size).toBe(0);
    expect(dag.reverseEdges.size).toBe(0);
  });
});

// ── detectCyclesAndComputeInDegrees ─────────────────────────────────────

describe('detectCyclesAndComputeInDegrees', () => {
  it('should detect no cycle in a linear chain A -> B -> C', () => {
    const dag = buildGraph([
      makeWO('A'),
      makeWO('B', ['A']),
      makeWO('C', ['B']),
    ]);
    const result = detectCyclesAndComputeInDegrees(dag);

    expect(result.hasCycle).toBe(false);
    expect(result.cycleNodeIds).toEqual([]);

    // Returns initial in-degrees (before Kahn's processing)
    expect(result.inDegrees.get('A')).toBe(0);
    expect(result.inDegrees.get('B')).toBe(1);
    expect(result.inDegrees.get('C')).toBe(1);
  });

  it('should detect a simple cycle A -> B -> C -> A', () => {
    const dag = buildGraph([
      makeWO('A', ['C']),
      makeWO('B', ['A']),
      makeWO('C', ['B']),
    ]);
    const result = detectCyclesAndComputeInDegrees(dag);

    expect(result.hasCycle).toBe(true);
    expect(result.cycleNodeIds).toHaveLength(3);
    expect(result.cycleNodeIds).toContain('A');
    expect(result.cycleNodeIds).toContain('B');
    expect(result.cycleNodeIds).toContain('C');
  });

  it('should handle a self-loop (A depends on A)', () => {
    const dag = buildGraph([makeWO('A', ['A'])]);
    const result = detectCyclesAndComputeInDegrees(dag);

    expect(result.hasCycle).toBe(true);
    expect(result.cycleNodeIds).toContain('A');
    // A has in-degree 1 from itself
    expect(result.inDegrees.get('A')).toBe(1);
  });

  it('should detect no cycle in a diamond pattern', () => {
    const dag = buildGraph([
      makeWO('A'),
      makeWO('B', ['A']),
      makeWO('C', ['A']),
      makeWO('D', ['B', 'C']),
    ]);
    const result = detectCyclesAndComputeInDegrees(dag);

    expect(result.hasCycle).toBe(false);
    expect(result.cycleNodeIds).toEqual([]);
  });

  it('should give correct initial in-degrees for a diamond pattern', () => {
    const dag = buildGraph([
      makeWO('A'),
      makeWO('B', ['A']),
      makeWO('C', ['A']),
      makeWO('D', ['B', 'C']),
    ]);

    // Check initial in-degrees via reverse edges (before Kahn's modifies them)
    expect(dag.reverseEdges.get('A')!.size).toBe(0);
    expect(dag.reverseEdges.get('B')!.size).toBe(1);
    expect(dag.reverseEdges.get('C')!.size).toBe(1);
    expect(dag.reverseEdges.get('D')!.size).toBe(2);
  });

  it('should assign in-degree 0 to isolated nodes', () => {
    const dag = buildGraph([
      makeWO('A'),
      makeWO('B'),
      makeWO('C'),
    ]);
    const result = detectCyclesAndComputeInDegrees(dag);

    expect(result.hasCycle).toBe(false);
    expect(result.inDegrees.get('A')).toBe(0);
    expect(result.inDegrees.get('B')).toBe(0);
    expect(result.inDegrees.get('C')).toBe(0);
  });

  it('should compute correct in-degree for large fan-in (A,B,C,D -> E)', () => {
    const dag = buildGraph([
      makeWO('A'),
      makeWO('B'),
      makeWO('C'),
      makeWO('D'),
      makeWO('E', ['A', 'B', 'C', 'D']),
    ]);

    // Before processing, E should have in-degree 4
    expect(dag.reverseEdges.get('E')!.size).toBe(4);

    const result = detectCyclesAndComputeInDegrees(dag);

    expect(result.hasCycle).toBe(false);
    // Returns initial in-degrees: E has 4 parents
    expect(result.inDegrees.get('E')).toBe(4);
  });

  it('should detect a cycle that only involves a subset of nodes', () => {
    // D -> E -> F -> D forms a cycle, but A -> B -> C is acyclic
    const dag = buildGraph([
      makeWO('A'),
      makeWO('B', ['A']),
      makeWO('C', ['B']),
      makeWO('D', ['F']),
      makeWO('E', ['D']),
      makeWO('F', ['E']),
    ]);
    const result = detectCyclesAndComputeInDegrees(dag);

    expect(result.hasCycle).toBe(true);
    // Only D, E, F should be in the cycle
    expect(result.cycleNodeIds).toHaveLength(3);
    expect(result.cycleNodeIds).toContain('D');
    expect(result.cycleNodeIds).toContain('E');
    expect(result.cycleNodeIds).toContain('F');

    // Initial in-degrees: A=0, B=1 (depends on A), C=1 (depends on B)
    expect(result.inDegrees.get('A')).toBe(0);
    expect(result.inDegrees.get('B')).toBe(1);
    expect(result.inDegrees.get('C')).toBe(1);
  });

  it('should handle an empty graph', () => {
    const dag = buildGraph([]);
    const result = detectCyclesAndComputeInDegrees(dag);

    expect(result.hasCycle).toBe(false);
    expect(result.cycleNodeIds).toEqual([]);
    expect(result.inDegrees.size).toBe(0);
  });

  it('should detect nodes downstream of a cycle as part of cycleNodeIds', () => {
    // A -> B -> A is a cycle. C depends on B, so C cannot be processed either.
    const dag = buildGraph([
      makeWO('A', ['B']),
      makeWO('B', ['A']),
      makeWO('C', ['B']),
    ]);
    const result = detectCyclesAndComputeInDegrees(dag);

    expect(result.hasCycle).toBe(true);
    // All three should be stuck — A and B form the cycle, C depends on B
    expect(result.cycleNodeIds).toHaveLength(3);
    expect(result.cycleNodeIds).toContain('A');
    expect(result.cycleNodeIds).toContain('B');
    expect(result.cycleNodeIds).toContain('C');
  });

  it('should handle a two-node cycle (A <-> B)', () => {
    const dag = buildGraph([
      makeWO('A', ['B']),
      makeWO('B', ['A']),
    ]);
    const result = detectCyclesAndComputeInDegrees(dag);

    expect(result.hasCycle).toBe(true);
    expect(result.cycleNodeIds).toHaveLength(2);
    expect(result.cycleNodeIds).toContain('A');
    expect(result.cycleNodeIds).toContain('B');
  });
});
