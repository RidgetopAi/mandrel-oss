import { QUERY_KEY_ROOTS, queryKeys } from './queryKeys';

// Pins every factory member to the exact array it returns for committed sample arguments.
// A key's shape is cache identity: changing it silently orphans cached data and breaks
// prefix invalidation, so a change here must be deliberate.

const PROJECT = 'p1';
const ID = 'id1';

const TABLE: ReadonlyArray<readonly [string, readonly unknown[], readonly unknown[]]> = [
  ['auth.all', queryKeys.auth.all, ['auth']],
  ['auth.profile', queryKeys.auth.profile(), ['auth', 'profile']],

  ['analytics.all', queryKeys.analytics.all, ['analytics']],
  ['analytics.trends', queryKeys.analytics.trends(7, PROJECT, 'a'), ['analytics', 'trends', 7, PROJECT, 'a']],
  ['analytics.taskStats', queryKeys.analytics.taskStats(PROJECT, '30d'), ['analytics', 'taskStats', PROJECT, '30d']],
  ['analytics.taskLeadTime', queryKeys.analytics.taskLeadTime(PROJECT, '30d'), ['analytics', 'taskLeadTime', PROJECT, '30d']],
  ['analytics.productive', queryKeys.analytics.productive(PROJECT, 7), ['analytics', 'productive', PROJECT, 7]],
  ['analytics.contextsByActor', queryKeys.analytics.contextsByActor(7, PROJECT), ['analytics', 'contextsByActor', 7, PROJECT]],
  ['analytics.tokenPatterns', queryKeys.analytics.tokenPatterns(7, PROJECT), ['analytics', 'tokenPatterns', 7, PROJECT]],

  ['attachments.all', queryKeys.attachments.all, ['attachments']],
  ['attachments.forTask', queryKeys.attachments.forTask(ID), ['attachments', 'list', ID]],
  ['attachments.bulkAll', queryKeys.attachments.bulkAll(), ['attachments', 'bulk']],
  ['attachments.bulk', queryKeys.attachments.bulk(['a', 'b']), ['attachments', 'bulk', ['a', 'b']]],

  ['calendar.all', queryKeys.calendar.all, ['calendar']],
  ['calendar.daySummary', queryKeys.calendar.daySummary('2026-01-02', PROJECT, 'UTC'), ['calendar', 'daySummary', '2026-01-02', PROJECT, 'UTC']],
  ['calendar.momentum', queryKeys.calendar.momentum('f', 't', PROJECT, null), ['calendar', 'momentum', 'f', 't', PROJECT, null]],
  ['calendar.tasks', queryKeys.calendar.tasks(100, PROJECT), ['calendar', 'tasks', 100, PROJECT]],

  ['contexts.all', queryKeys.contexts.all, ['contexts']],
  ['contexts.byProject', queryKeys.contexts.byProject(PROJECT), ['contexts', PROJECT]],
  ['contexts.lists', queryKeys.contexts.lists(), ['contexts', 'list']],
  ['contexts.list', queryKeys.contexts.list(PROJECT, 'q', 'code', 'newest'), ['contexts', 'list', PROJECT, 'q', 'code', 'newest']],
  ['contexts.statsAll', queryKeys.contexts.statsAll(), ['contexts', 'stats']],
  ['contexts.stats', queryKeys.contexts.stats(PROJECT), ['contexts', 'stats', PROJECT]],
  ['contexts.detail', queryKeys.contexts.detail(ID), ['contexts', 'detail', ID]],
  ['contexts.links', queryKeys.contexts.links(ID), ['contexts', 'links', ID]],
  ['contexts.related', queryKeys.contexts.related(ID), ['contexts', 'related', ID]],

  ['dashboard.all', queryKeys.dashboard.all, ['dashboard']],
  ['dashboard.stats', queryKeys.dashboard.stats(PROJECT), ['dashboard', 'stats', PROJECT]],
  ['dashboard.decisionCount', queryKeys.dashboard.decisionCount(PROJECT), ['dashboard', 'decisionCount', PROJECT]],
  ['dashboard.trends', queryKeys.dashboard.trends(14, PROJECT), ['dashboard', 'trends', 14, PROJECT]],
  ['dashboard.byActor', queryKeys.dashboard.byActor(500, PROJECT), ['dashboard', 'byActor', 500, PROJECT]],
  ['dashboard.throughput', queryKeys.dashboard.throughput('30d', PROJECT), ['dashboard', 'throughput', '30d', PROJECT]],
  ['dashboard.recentProjects', queryKeys.dashboard.recentProjects(PROJECT), ['dashboard', 'recentProjects', PROJECT]],

  ['reports.all', queryKeys.reports.all, ['reports']],
  ['reports.list', queryKeys.reports.list(PROJECT, 'digest'), ['reports', 'list', PROJECT, 'digest']],
  ['reports.unreadCount', queryKeys.reports.unreadCount(), ['reports', 'unreadCount']],
  ['decisionInbox.all', queryKeys.decisionInbox.all, ['decisionInbox']],
  ['decisionInbox.list', queryKeys.decisionInbox.list(PROJECT, 'open'), ['decisionInbox', 'list', PROJECT, 'open']],
  ['decisionInbox.openCount', queryKeys.decisionInbox.openCount(), ['decisionInbox', 'openCount']],

  ['decisions.all', queryKeys.decisions.all, ['decisions']],
  ['decisions.lists', queryKeys.decisions.lists(), ['decisions', 'list']],
  ['decisions.list', queryKeys.decisions.list(PROJECT, 'q', 'active'), ['decisions', 'list', PROJECT, 'q', 'active']],
  ['decisions.stats', queryKeys.decisions.stats(PROJECT), ['decisions', 'stats', PROJECT]],
  ['decisions.detail', queryKeys.decisions.detail(ID), ['decisions', 'detail', ID]],
  ['decisions.links', queryKeys.decisions.links(ID), ['decisions', 'links', ID]],

  ['embeddings.all', queryKeys.embeddings.all, ['embeddings']],
  ['embeddings.datasets', queryKeys.embeddings.datasets(PROJECT), ['embeddings', 'datasets', PROJECT]],
  ['embeddings.datasets (none)', queryKeys.embeddings.datasets(), ['embeddings', 'datasets', 'none']],
  ['embeddings.similarity', queryKeys.embeddings.similarity('d1', 5, 6, PROJECT), ['embeddings', 'similarity', PROJECT, 'd1', 5, 6]],
  ['embeddings.projection', queryKeys.embeddings.projection('d1', 'umap', 200, PROJECT), ['embeddings', 'projection', PROJECT, 'd1', 'umap', 200]],
  ['embeddings.clusters', queryKeys.embeddings.clusters('d1', 4, PROJECT), ['embeddings', 'clusters', PROJECT, 'd1', 4]],
  ['embeddings.metrics', queryKeys.embeddings.metrics('d1', PROJECT), ['embeddings', 'metrics', PROJECT, 'd1']],
  ['embeddings.metrics (none)', queryKeys.embeddings.metrics(undefined), ['embeddings', 'metrics', 'none', 'none']],
  ['embeddings.relationships', queryKeys.embeddings.relationships(PROJECT), ['embeddings', 'relationships', PROJECT]],
  ['embeddings.knowledge', queryKeys.embeddings.knowledge(PROJECT), ['embeddings', 'knowledge', PROJECT]],
  ['embeddings.usage', queryKeys.embeddings.usage(PROJECT), ['embeddings', 'usage', PROJECT]],

  ['projects.all', queryKeys.projects.all, ['projects']],
  ['projects.lists', queryKeys.projects.lists(), ['projects', 'list']],
  ['projects.list', queryKeys.projects.list({ page: 1 }), ['projects', 'list', { page: 1 }]],
  ['projects.list (no filters)', queryKeys.projects.list(), ['projects', 'list', undefined]],
  ['projects.detail', queryKeys.projects.detail(ID), ['projects', 'detail', ID]],
  ['projects.insights', queryKeys.projects.insights(ID), ['projects', 'insights', ID]],
  ['projects.sessions', queryKeys.projects.sessions(ID), ['projects', 'sessions', ID]],
  ['projects.decisions', queryKeys.projects.decisions(ID), ['projects', 'decisions', ID]],

  ['resolveNav.all', queryKeys.resolveNav.all, ['resolveNav']],
  ['resolveNav.target', queryKeys.resolveNav.target(ID), ['resolveNav', ID]],

  ['sessions.all', queryKeys.sessions.all, ['sessions']],
  ['sessions.lists', queryKeys.sessions.lists(), ['sessions', 'list']],
  ['sessions.list', queryKeys.sessions.list(50, PROJECT, null), ['sessions', 'list', 50, PROJECT, null]],
  ['sessions.detail', queryKeys.sessions.detail(ID), ['sessions', 'detail', ID]],
  ['sessions.files', queryKeys.sessions.files(ID), ['sessions', 'files', ID]],
  ['sessions.current', queryKeys.sessions.current(), ['sessions', 'current']],
  ['sessions.latest', queryKeys.sessions.latest(), ['sessions', 'latest']],
  ['sessions.evidence', queryKeys.sessions.evidence(['t1']), ['sessions', 'evidence', ['t1']]],

  ['settings.all', queryKeys.settings.all, ['settings']],
  ['settings.apiTokens', queryKeys.settings.apiTokens(), ['settings', 'api-tokens']],

  ['tasks.all', queryKeys.tasks.all, ['tasks']],
  ['tasks.lists', queryKeys.tasks.lists(), ['tasks', 'list']],
  ['tasks.list', queryKeys.tasks.list(PROJECT, 'todo', null), ['tasks', 'list', PROJECT, 'todo', null]],
  ['tasks.column', queryKeys.tasks.column(PROJECT, 'todo', 'build', null, true, 25, 'card'), ['tasks', 'list', 'col', PROJECT, 'todo', 'build', null, true, 25, 'card', null, null]],
  ['tasks.statsAll', queryKeys.tasks.statsAll(), ['tasks', 'stats']],
  ['tasks.stats', queryKeys.tasks.stats(PROJECT), ['tasks', 'stats', PROJECT]],
  ['tasks.leadTimeAll', queryKeys.tasks.leadTimeAll(), ['tasks', 'leadTime']],
  ['tasks.leadTime', queryKeys.tasks.leadTime(PROJECT, '30d'), ['tasks', 'leadTime', PROJECT, '30d']],
  ['tasks.throughputAll', queryKeys.tasks.throughputAll(), ['tasks', 'throughput']],
  ['tasks.throughput', queryKeys.tasks.throughput(PROJECT, '30d'), ['tasks', 'throughput', PROJECT, '30d']],
  ['tasks.completedByActorAll', queryKeys.tasks.completedByActorAll(), ['tasks', 'completedByActor']],
  ['tasks.completedByActor', queryKeys.tasks.completedByActor(PROJECT, '30d'), ['tasks', 'completedByActor', PROJECT, '30d']],
  ['tasks.idResolve', queryKeys.tasks.idResolve(ID), ['tasks', 'idResolve', ID]],
  ['tasks.detail', queryKeys.tasks.detail(ID), ['tasks', 'detail', ID]],
  ['tasks.actorOptions', queryKeys.tasks.actorOptions(PROJECT), ['tasks', 'actorOptions', PROJECT]],
  ['tasks.links', queryKeys.tasks.links(ID), ['tasks', 'links', ID]],

  ['treewalker.all', queryKeys.treewalker.all, ['treewalker']],
  ['treewalker.branchesAll', queryKeys.treewalker.branchesAll(), ['treewalker', 'branches']],
  ['treewalker.branches', queryKeys.treewalker.branches(PROJECT, 'q', 30), ['treewalker', 'branches', PROJECT, 'q', 30]],
  ['treewalker.branchesByIds', queryKeys.treewalker.branchesByIds(PROJECT, 'k'), ['treewalker', 'branches-by-ids', PROJECT, 'k']],
  ['treewalker.trunk', queryKeys.treewalker.trunk(PROJECT), ['treewalker', 'trunk', PROJECT]],
  ['treewalker.thread', queryKeys.treewalker.thread('a1', PROJECT), ['treewalker', 'thread', 'a1', PROJECT]],
  ['treewalker.why', queryKeys.treewalker.why('r1', PROJECT), ['treewalker', 'why', 'r1', PROJECT]],
];

// Every member of the factory, as `group.member`, so the table cannot silently miss one.
function allMemberPaths(): string[] {
  const out: string[] = [];
  for (const [group, members] of Object.entries(queryKeys)) {
    for (const name of Object.keys(members)) out.push(`${group}.${name}`);
  }
  return out;
}

describe('queryKeys factory', () => {
  it.each(TABLE.map((row) => [...row]))('%s returns the pinned array', (_name, actual, expected) => {
    expect(actual).toEqual(expected);
  });

  it('the table covers every factory member', () => {
    const covered = new Set(TABLE.map(([name]) => name.replace(/ \(.*\)$/, '')));
    expect(allMemberPaths().filter((p) => !covered.has(p))).toEqual([]);
  });

  it('declares exactly these roots', () => {
    expect([...QUERY_KEY_ROOTS]).toEqual([
      'auth',
      'analytics',
      'attachments',
      'calendar',
      'contexts',
      'dashboard',
      'decisionInbox',
      'decisions',
      'embeddings',
      'projects',
      'reports',
      'resolveNav',
      'sessions',
      'settings',
      'tasks',
      'treewalker',
    ]);
  });

  it("every key's first element is one of the declared roots", () => {
    const roots = new Set(QUERY_KEY_ROOTS);
    for (const [name, actual] of TABLE) {
      expect(roots.has(actual[0] as string), `${name} starts with ${String(actual[0])}`).toBe(true);
    }
  });
});
