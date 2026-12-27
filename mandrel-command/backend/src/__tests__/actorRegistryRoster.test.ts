/**
 * The shared actor roster, read through the backend's lookup helpers. The 13 pairs are
 * literals, in declaration order, so a change to the roster in `@mandrel/contracts` fails
 * here instead of being echoed back by the constant under test. No database.
 */
import * as contracts from '@mandrel/contracts';
import * as registry from '../config/actorRegistry';
import { knownActorKind, listBuiltinActors } from '../config/actorRegistry';

const ROSTER = [
  { actor: 'operator', kind: 'human' },
  { actor: 'carol', kind: 'human' },
  { actor: 'coordinator', kind: 'agent' },
  { actor: 'reviewer', kind: 'agent' },
  { actor: 'researcher', kind: 'agent' },
  { actor: 'ops-bot', kind: 'agent' },
  { actor: 'auditor', kind: 'agent' },
  { actor: 'builder', kind: 'agent' },
  { actor: 'anonymous', kind: 'agent' },
  { actor: 'tick', kind: 'automation' },
  { actor: 'deploy-smoke', kind: 'automation' },
  { actor: 'cron', kind: 'automation' },
  { actor: 'coordinator-alert-sink', kind: 'automation' },
] as const;

describe('actor roster via listBuiltinActors / knownActorKind', () => { // db-gate-exempt: pure lookups over an in-memory table
  it('lists exactly the 13 built-in pairs, in order', () => {
    expect(listBuiltinActors()).toEqual(ROSTER);
  });

  it.each(ROSTER)('knownActorKind($actor) is $kind', ({ actor, kind }) => {
    expect(knownActorKind(actor)).toBe(kind);
  });

  it('matches case-insensitively and ignores surrounding whitespace', () => {
    expect(knownActorKind('Builder')).toBe('agent');
    expect(knownActorKind('  OPERATOR ')).toBe('human');
  });

  it('classifies builder- and reviewer- family members by prefix', () => {
    expect(knownActorKind('builder-lane-x')).toBe('agent');
    expect(knownActorKind('reviewer-zz')).toBe('agent');
  });

  it('answers null for an unknown, composite, empty or blank actor', () => {
    expect(knownActorKind('Operator + Coordinator')).toBeNull();
    expect(knownActorKind('')).toBeNull();
    expect(knownActorKind('   ')).toBeNull();
  });
});

describe('single declaration of the actor roster', () => {
  it('re-exports the very objects @mandrel/contracts declares, not copies', () => {
    expect(registry.BUILTIN_ACTOR_KINDS).toBe(contracts.BUILTIN_ACTOR_KINDS);
    expect(registry.ACTOR_PREFIX_RULES).toBe(contracts.ACTOR_PREFIX_RULES);
  });
});
