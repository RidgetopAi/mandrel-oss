/**
 * MANDREL_TEST_MAX_WORKERS: the backend jest config honours the one shared worker-cap env.
 * Helper semantics are pinned in mcp-server/src/tests/testMaxWorkers.unit.test.ts.
 */

const KEY = 'MANDREL_TEST_MAX_WORKERS';

function loadConfig(): { maxWorkers?: number } {
  let cfg: { maxWorkers?: number } = {};
  jest.isolateModules(() => {
    cfg = jest.requireActual('../../jest.config.js');
  });
  return cfg;
}

describe('backend jest config worker cap', () => {
  const saved = process.env[KEY];
  afterEach(() => {
    if (saved === undefined) delete process.env[KEY];
    else process.env[KEY] = saved;
  });

  it('MANDREL_TEST_MAX_WORKERS=2 -> maxWorkers === 2', () => {
    process.env[KEY] = '2';
    expect(loadConfig().maxWorkers).toBe(2);
  });

  it('unset -> undefined', () => {
    delete process.env[KEY];
    expect(loadConfig().maxWorkers).toBeUndefined();
  });

  it('invalid value fails the config load', () => {
    process.env[KEY] = '-1';
    expect(() => loadConfig()).toThrow(/MANDREL_TEST_MAX_WORKERS/);
  });
});
