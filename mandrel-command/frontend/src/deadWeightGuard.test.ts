import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Guards verified-dead files and unused deps must stay deleted.
const frontendRoot = resolve(__dirname, '..');
const DELETED_SRC_FILES = [
  'api/monitoringClient.ts',
  'api/client.ts',
  'api/generated/core',
  'api/generated/services',
  'hooks/useMonitoring.ts',
  'components/SseStatus.tsx',
  'config/searchConfig.ts',
  'hooks/useAiModels.ts',
  'hooks/useFeatureFlag.ts',
  'hooks/useValidatedForm.ts',
  'components/projects/ValidatedProjectForm.tsx',
  'types/generated.ts',
  'utils/contextHelpers.tsx',
  'api/sessionsClient.ts',
  'api/embeddingsClient.ts',
  'api/mandrelApiClient.ts',
];
const REMOVED_DEPS = [
  'dagre',
  '@dagrejs/dagre',
  '@types/dagre',
  'date-fns',
  'dayjs',
  '@sentry/tracing',
  '@tanstack/react-query-devtools',
];

describe('dead-weight guard', () => {
  it.each(DELETED_SRC_FILES)('src/%s stays deleted', (file) => {
    expect(existsSync(resolve(frontendRoot, 'src', file))).toBe(false);
  });

  it('hooks/useProjects.ts exports only useProjects and useLatestSession', () => {
    const src = readFileSync(resolve(frontendRoot, 'src/hooks/useProjects.ts'), 'utf8');
    const values = [...src.matchAll(/^export\s+(?:const|function|async function|class|let|var)\s+(\w+)/gm)].map((m) => m[1]);
    expect(values.sort()).toEqual(['useLatestSession', 'useProjects']);
    expect(src).not.toMatch(/^export\s*\{/m);
  });

  it('removed deps are not declared in frontend package.json', () => {
    const pkg = JSON.parse(readFileSync(resolve(frontendRoot, 'package.json'), 'utf8'));
    const declared = { ...pkg.dependencies, ...pkg.devDependencies };
    for (const dep of REMOVED_DEPS) expect(declared).not.toHaveProperty(dep);
  });

  it('root test:frontend does not use react-scripts', () => {
    const root = JSON.parse(readFileSync(resolve(frontendRoot, '../../package.json'), 'utf8'));
    expect(root.scripts['test:frontend']).toContain('vitest run');
    expect(JSON.stringify(root)).not.toContain('react-scripts');
  });
});
