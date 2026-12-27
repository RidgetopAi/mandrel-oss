/**
 * The shared actor roster, read through the MCP server's classifier. The 13 actor/kind
 * pairs are written out as literals so a change to the roster in `@mandrel/contracts`
 * fails here rather than being echoed back by the constant under test.
 */
import { describe, it, expect } from 'vitest';
import * as contracts from '@mandrel/contracts';
import * as registry from '../config/actorRegistry.js';
import { classifyActor, isRegisteredActor } from '../config/actorRegistry.js';

const ROSTER: ReadonlyArray<readonly [string, 'human' | 'agent' | 'automation']> = [
  ['operator', 'human'],
  ['carol', 'human'],
  ['coordinator', 'agent'],
  ['reviewer', 'agent'],
  ['researcher', 'agent'],
  ['ops-bot', 'agent'],
  ['auditor', 'agent'],
  ['builder', 'agent'],
  ['anonymous', 'agent'],
  ['tick', 'automation'],
  ['deploy-smoke', 'automation'],
  ['cron', 'automation'],
  ['coordinator-alert-sink', 'automation'],
];

describe('actor roster via classifyActor / isRegisteredActor', () => {
  it.each(ROSTER)('classifies %s as %s', (actor, kind) => {
    expect(classifyActor(actor)).toBe(kind);
  });

  it.each(ROSTER)('%s is registered', (actor) => {
    expect(isRegisteredActor(actor)).toBe(true);
  });

  it('registers members of the builder- and reviewer- families', () => {
    expect(isRegisteredActor('builder-lane-x')).toBe(true);
    expect(isRegisteredActor('reviewer-zz')).toBe(true);
    expect(classifyActor('builder-lane-x')).toBe('agent');
    expect(classifyActor('reviewer-zz')).toBe('agent');
  });

  it('does not register an unregistered family', () => {
    expect(isRegisteredActor('scout-lane-x')).toBe(false);
    expect(isRegisteredActor('payroll-bot')).toBe(false);
  });
});

describe('single declaration of the actor roster', () => {
  it('re-exports the very objects @mandrel/contracts declares, not copies', () => {
    expect(registry.BUILTIN_ACTOR_KINDS).toBe(contracts.BUILTIN_ACTOR_KINDS);
    expect(registry.ACTOR_PREFIX_RULES).toBe(contracts.ACTOR_PREFIX_RULES);
    expect(registry.ACTOR_ANONYMOUS).toBe(contracts.ACTOR_ANONYMOUS);
  });
});
