/**
 * classifySupersession — DB-free. Expected values are literals over hand-built state.
 * Direction: superseded_by = X on D means X replaces D; the agreeing edge runs X -> D.
 */
import { describe, test, expect } from 'vitest';
import { classifySupersession } from '../services/supersessionClassify.js';
import type {
  SupersedesEdgeRow,
  SupersessionDecisionRow,
  SupersessionState,
} from '../types/supersession.js';

const P = 'proj-1';
const dec = (id: string, over: Partial<SupersessionDecisionRow> = {}): SupersessionDecisionRow => ({
  id,
  projectId: P,
  status: 'active',
  supersededBy: null,
  archived: false,
  ...over,
});
let n = 0;
const edge = (fromId: string, toId: string, fromType = 'decision'): SupersedesEdgeRow => ({
  id: `edge-${++n}`,
  fromId,
  fromType,
  toId,
  mintVia: 'link-tool',
});
const state = (decisions: SupersessionDecisionRow[], edges: SupersedesEdgeRow[] = []): SupersessionState => ({
  decisions,
  edges,
});
const ptr = (id: string, to: string, over: Partial<SupersessionDecisionRow> = {}) =>
  dec(id, { status: 'superseded', supersededBy: to, ...over });

describe('classifySupersession', () => {
  test('empty input gives every class empty', () => {
    expect(classifySupersession(state([]))).toEqual({
      missingEdge: [],
      danglingPointer: [],
      crossProject: [],
      pointerWithoutStatus: [],
      contradictingEdge: [],
      edgeOnly: [],
      statusOnly: [],
      cycles: [],
    });
  });

  test('a pointer D -> X with the edge X -> D is in no class', () => {
    const r = classifySupersession(state([ptr('D', 'X'), dec('X')], [edge('X', 'D')]));
    expect(r).toEqual(classifySupersession(state([])));
  });

  test('a pointer with no edge is missingEdge naming D and X', () => {
    const r = classifySupersession(state([ptr('D', 'X'), dec('X')]));
    expect(r.missingEdge).toEqual([{ decisionId: 'D', replacementId: 'X', projectId: P }]);
  });

  test('a pointer with only the edge D -> X is missingEdge and contradictingEdge, not edgeOnly', () => {
    const r = classifySupersession(state([ptr('D', 'X'), dec('X')], [edge('D', 'X')]));
    expect(r.missingEdge.map((m) => m.decisionId)).toEqual(['D']);
    expect(r.contradictingEdge.map((e) => [e.fromId, e.toId])).toEqual([['D', 'X']]);
    expect(r.edgeOnly).toEqual([]);
  });

  test('a decision -> decision edge with no pointer is edgeOnly; an edge from a context is not', () => {
    const r = classifySupersession(state([dec('A'), dec('B')], [edge('A', 'B')]));
    expect(r.edgeOnly.map((e) => [e.fromId, e.toId])).toEqual([['A', 'B']]);
    const c = classifySupersession(state([dec('B')], [edge('CTX', 'B', 'context')]));
    expect(c.edgeOnly).toEqual([]);
    expect(c.contradictingEdge).toEqual([]);
  });

  test('superseded status with no pointer and no edge is statusOnly; an edge into it clears it', () => {
    expect(classifySupersession(state([dec('S', { status: 'superseded' })])).statusOnly).toEqual(['S']);
    const withEdge = classifySupersession(
      state([dec('S', { status: 'superseded' }), dec('N')], [edge('N', 'S')])
    );
    expect(withEdge.statusOnly).toEqual([]);
  });

  test('a pointer to an absent decision is danglingPointer, not missingEdge', () => {
    const r = classifySupersession(state([ptr('D', 'GONE')]));
    expect(r.danglingPointer).toEqual([{ decisionId: 'D', pointsTo: 'GONE' }]);
    expect(r.missingEdge).toEqual([]);
  });

  test('a pointer into another project is crossProject, not missingEdge', () => {
    const r = classifySupersession(state([ptr('D', 'X'), dec('X', { projectId: 'proj-2' })]));
    expect(r.crossProject).toEqual([
      { decisionId: 'D', replacementId: 'X', decisionProjectId: P, replacementProjectId: 'proj-2' },
    ]);
    expect(r.missingEdge).toEqual([]);
  });

  test('a pointer without superseded status is pointerWithoutStatus', () => {
    const r = classifySupersession(state([dec('D', { supersededBy: 'X' }), dec('X')], [edge('X', 'D')]));
    expect(r.pointerWithoutStatus).toEqual([{ decisionId: 'D', replacementId: 'X', status: 'active' }]);
  });

  test('cycles of one, two and three are each reported once and never reach missingEdge', () => {
    expect(classifySupersession(state([ptr('A', 'A')])).cycles).toEqual([['A']]);
    const two = classifySupersession(state([ptr('B', 'C'), ptr('C', 'B')]));
    expect(two.cycles).toEqual([['B', 'C']]);
    const three = classifySupersession(state([ptr('D', 'F'), ptr('E', 'D'), ptr('F', 'E')]));
    expect(three.cycles).toEqual([['D', 'F', 'E']]);
    for (const r of [two, three, classifySupersession(state([ptr('A', 'A')]))]) {
      expect(r.missingEdge).toEqual([]);
    }
  });

  test('a pointer into a cycle is missingEdge', () => {
    const r = classifySupersession(state([ptr('E', 'C1'), ptr('C1', 'C2'), ptr('C2', 'C1')]));
    expect(r.cycles).toEqual([['C1', 'C2']]);
    expect(r.missingEdge.map((m) => [m.decisionId, m.replacementId])).toEqual([['E', 'C1']]);
  });
});
