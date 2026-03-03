import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ReflowService } from './reflow/reflow.service.js';
import type { ReflowInput } from './types.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const scenarios = [
  'scenario-1-delay-cascade.json',
  'scenario-2-shift-boundary.json',
  'scenario-3-maintenance-conflict.json',
  'scenario-4-complex-multi-constraint.json',
  'scenario-5-impossible-schedule.json',
];

const scenarioTitles: Record<string, string> = {
  'scenario-1-delay-cascade.json': 'Scenario 1: Delay Cascade',
  'scenario-2-shift-boundary.json': 'Scenario 2: Shift Boundary',
  'scenario-3-maintenance-conflict.json': 'Scenario 3: Maintenance Conflict',
  'scenario-4-complex-multi-constraint.json': 'Scenario 4: Complex Multi-Constraint',
  'scenario-5-impossible-schedule.json': 'Scenario 5: Impossible Schedule',
};

function main(): void {
  const dataDir = join(__dirname, '..', 'data');
  const service = new ReflowService();

  for (const file of scenarios) {
    const title = scenarioTitles[file] ?? file;
    console.log(`\n${'='.repeat(60)}`);
    console.log(`=== ${title} ===`);
    console.log(`${'='.repeat(60)}\n`);

    try {
      const filePath = join(dataDir, file);
      const raw = readFileSync(filePath, 'utf-8');
      const input: ReflowInput = JSON.parse(raw);

      const result = service.reflow(input);

      // Print explanation
      console.log(result.explanation);

      // Print changes in compact format
      if (result.changes.length > 0) {
        console.log('\nChanges:');
        for (const change of result.changes) {
          const oldStart = change.oldStartDate.slice(0, 16);
          const newStart = change.newStartDate.slice(0, 16);
          console.log(`  ${change.workOrderId}: ${oldStart} → ${newStart} (${change.reason})`);
        }
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.log(`Error: ${message}`);
    }

    console.log(`\n${'-'.repeat(60)}`);
  }
}

main();
