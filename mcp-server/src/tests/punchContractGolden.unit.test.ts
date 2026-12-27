/**
 * PUNCH CONTRACT GOLDEN — the stage-to-status check reads the live trigger on the test database; the rest is pure.
 *
 * The reference loop (loop/) carries its own copy of the punch vocabulary because it is a client
 * of the public tool API and must not import from mcp-server. Both packages are pinned to the one
 * file loop/test/fixtures/punch-contract.golden.json; loop/test/golden.test.ts is the other half.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { db } from '../config/database.js';
import { TASK_CLAIM_CONFIG } from '../config/claimConfig.js';
import { validateToolArguments } from '../middleware/validation.js';
import {
  PUNCH_CLAUSE_OWNERS,
  PUNCH_PROOF_KINDS,
  TASK_STAGES,
} from '../config/taskStageConfig.js';

const GOLDEN = fileURLToPath(new URL('../../../loop/test/fixtures/punch-contract.golden.json', import.meta.url));
const golden = JSON.parse(readFileSync(GOLDEN, 'utf8'));

describe('punch contract golden (mcp-server half)', () => {
  it('TASK_STAGES equals the golden stages', () => expect([...TASK_STAGES]).toEqual(golden.stages));
  it('PUNCH_PROOF_KINDS equals the golden proofKinds', () =>
    expect([...PUNCH_PROOF_KINDS]).toEqual(golden.proofKinds));
  it('PUNCH_CLAUSE_OWNERS equals the golden clauseOwners', () =>
    expect([...PUNCH_CLAUSE_OWNERS]).toEqual(golden.clauseOwners));
});

describe('punch contract golden: claim and top-level punch rules (mcp-server half)', () => {
  it('a default claim accepts the golden statuses', () =>
    expect(TASK_CLAIM_CONFIG.defaultAllowedStatuses).toEqual(golden.claim.defaultAllowedStatuses));
  it('the claimable ceiling equals the golden', () =>
    expect(TASK_CLAIM_CONFIG.claimableStatuses).toEqual(golden.claim.claimableStatuses));

  it('a top-level punch keeps exactly the golden keys and drops loop-owned ones', () => {
    const valid: Record<string, unknown> = {
      doneWhen: 'x',
      proofKind: 'test',
      source: 'machine',
      touches: ['a'],
      dependsOn: [],
    };
    const loopOwned = ['branch', 'sha', 'lane', 'dispatchFailures'];
    const offered = {
      ...Object.fromEntries(golden.topLevelPunchKeys.map((k: string) => [k, valid[k]])),
      ...Object.fromEntries(loopOwned.map((k) => [k, 'v'])),
    };
    const parsed = validateToolArguments('task_update', { taskId: 'a'.repeat(8), punch: offered });
    expect(Object.keys(parsed.punch).sort()).toEqual([...golden.topLevelPunchKeys].sort());
  });

  // Since v0.78.0 (P2b server-side punch merge rules) `build` and `verdict` are ACCEPTED punch keys on
  // purpose (validation.ts punch param); their shapes are validated on write by punchMergeRuleConfig.
  it('build and verdict sent through the punch argument are kept, not stripped', () => {
    const build = { sha: 'abc' };
    const verdict = { result: 'pass' };
    const parsed = validateToolArguments('task_update', { taskId: 'a'.repeat(8), punch: { build, verdict } });
    expect(parsed.punch.build).toEqual(build);
    expect(parsed.punch.verdict).toEqual(verdict);
  });

});

describe('punch contract golden: stage to status derivation (live trigger)', () => {
  it('a task inserted at each stage derives the golden status', async () => {
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const project = await client.query(`INSERT INTO projects (name) VALUES ($1) RETURNING id`, [
        `punch-golden-${Date.now()}`,
      ]);
      for (const [stage, status] of Object.entries<string>(golden.stageStatus)) {
        const row = await client.query(
          `INSERT INTO tasks (project_id, title, type, priority, status, stage)
           VALUES ($1, $2, 'general', 'medium', 'todo', $3) RETURNING status`,
          [project.rows[0].id, `golden ${stage}`, stage],
        );
        expect(row.rows[0].status, `${stage} -> ${status}`).toBe(status);
      }
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
