# Production Schedule Reflow System

A production schedule reflow system for a manufacturing facility that intelligently reschedules work orders when disruptions occur (delays, machine breakdowns), respecting dependencies, shift schedules, maintenance windows, and work center capacity.

## Quick Start

```bash
npm install
npm start          # Run all 5 scenarios
npm test           # Run test suite (99 tests)
```

## How It Works

When disruptions occur — an order runs late, a machine goes down — all downstream work orders need rescheduling. The reflow algorithm takes the current schedule and produces a valid one that respects all constraints.

### Input
- **Work orders** with start/end dates, durations, dependencies, and work center assignments
- **Work centers** with shift schedules and maintenance windows
- **Manufacturing orders** for context

### Output
- **Updated schedule** with corrected start/end dates
- **Change list** detailing what moved, by how much, and why
- **Human-readable explanation**

## Algorithm

### Ready-Queue List Scheduling with DAG Validation

The algorithm uses a **two-layer architecture**:

| Layer | Responsibility |
|-------|---------------|
| **Calendar Layer** | Defines WHEN work can happen (shift windows minus maintenance) |
| **Resource Layer** | Defines WHERE work is placed (timeline of scheduled orders) |

### Pipeline

1. **Validate inputs** — fail-fast on bad data (missing refs, cycles, duplicates)
2. **Build dependency graph** — DAG from work order dependencies
3. **Detect cycles** — Kahn's algorithm identifies circular dependencies
4. **Compute working intervals** — Per work center: shifts − maintenance = available time
5. **Initialize timelines** — Place immovable maintenance blocks
6. **Schedule** — Ready-queue pops orders by priority, finds earliest valid slot via iterative retry
7. **Validate result** — Defense-in-depth: no overlaps, deps satisfied, times within shifts

### Ready-Queue Priority

Orders are scheduled in deterministic priority order:
```
(effectiveStart ASC, originalStartDate ASC, workOrderNumber ASC)
```
where `effectiveStart = max(dependency end times, original start date)`.

### Key Algorithms

- **`addWorkingMinutes`** — Consumes working minutes across shift intervals, skipping gaps
- **`findEarliestSlot`** — Iterative retry: try a slot → overlap? → jump past it → retry
- **`nextWorkingTime`** — Snaps a timestamp to the next valid working instant
- **Kahn's algorithm** — Cycle detection + in-degree computation for the ready queue

### Constraints (Hard Requirements)

- No work center overlaps (one order at a time)
- All dependencies satisfied (parent must finish before child starts)
- Work only during shift hours (pauses outside shifts, resumes next shift)
- Maintenance windows respected (immovable blocked time)
- Half-open interval semantics: `[start, end)` — a parent ending at 10:00 allows a child to start at 10:00

## Project Structure

```
src/
├── types.ts                    # All type definitions
├── index.ts                    # CLI entry point
├── reflow/
│   ├── reflow.service.ts       # Main orchestrator (9-step pipeline)
│   └── constraint-checker.ts   # Post-reflow validation
├── graph/
│   └── dependency-graph.ts     # DAG: Kahn's algorithm, cycle detection
├── scheduler/
│   └── scheduler.ts            # Ready-queue, findEarliestSlot, timelines
└── utils/
    ├── date-utils.ts           # Calendar layer (working intervals, time math)
    └── validation.ts           # Input validation

tests/
├── date-utils.test.ts          # 47 tests — shift boundaries, night shifts, maintenance
├── dependency-graph.test.ts    # 19 tests — DAG, cycles, fan-in/out, missing refs
├── scheduler.test.ts           # 20 tests — conflict resolution, ready-queue ordering
└── reflow.test.ts              # 13 tests — full integration scenarios

data/
├── scenario-1-delay-cascade.json
├── scenario-2-shift-boundary.json
├── scenario-3-maintenance-conflict.json
├── scenario-4-complex-multi-constraint.json
└── scenario-5-impossible-schedule.json
```

## Sample Scenarios

| # | Scenario | Demonstrates |
|---|----------|-------------|
| 1 | **Delay Cascade** | 3-order dependency chain, delay propagation across shifts |
| 2 | **Shift Boundary** | Work splits across overnight gap (Mon 4PM → Tue 9AM) |
| 3 | **Maintenance Conflict** | Orders rerouted around maintenance window |
| 4 | **Complex Multi-Constraint** | Diamond deps, cross-center deps, setup time, maintenance |
| 5 | **Impossible Schedule** | Circular dependency → clear error message |

## Tech Stack

| Tool | Purpose |
|------|---------|
| TypeScript (strict) | Type safety |
| Luxon | Date parsing/formatting at I/O edges; epoch ms internally |
| Vitest | Fast test runner with native TS support |
| tsx | Fast TS execution via esbuild |

## Design Decisions

1. **Epoch ms internally, Luxon at edges** — Fast arithmetic in scheduling loops
2. **Two-layer architecture** — Calendar and resource layers separated to avoid double-counting maintenance
3. **Ready-queue over raw topo sort** — Deterministic priority preserves schedule stability
4. **Half-open intervals** — Consistent semantics; `parent.end == child.start` is valid
5. **Fail-fast validation** — Bad data caught before scheduling begins
6. **Constraint checker as separate module** — Validates output independently (defense in depth)
7. **MAX_HORIZON = 365 days** — Prevents infinite loops; produces actionable error messages

## Bonus Features

- **Setup time** — `setupTimeMinutes` prepended to job duration
- **Night shift support** — Shifts wrapping past midnight (e.g., 22:00–06:00)
- **DAG with cycle detection** — Kahn's algorithm identifies circular dependencies
- **99 automated tests** — Unit + integration covering all edge cases
- **5 sample scenarios** — Including impossible schedule detection
