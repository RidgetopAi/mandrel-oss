/**
 * The short-id floors read through ONE env parser (@mandrel/contracts shortIdFloorFromEnv):
 * a zero, negative, fractional or non-numeric setting gives the same floor everywhere,
 * so the Command search box and the Command id resolver cannot disagree with mcp-server.
 */

import { SHORT_ID_MIN_LENGTH, shortIdFloorFromEnv } from '@mandrel/contracts';

const ENV_SETTINGS: Array<string | undefined> = [undefined, '0', '-1', '6.5', '12abc', '6', '12'];
const FLOOR_ENVS = ['SEARCH_ID_PREFIX_MIN_LENGTH', 'RESOLVE_SHORT_ID_MIN_LENGTH'] as const;

interface Loaded {
  searchFloor: number;
  resolveFloor: number;
  looksLikeId: (q: string) => boolean;
}

function loadFresh(value: string | undefined): Loaded {
  const saved = FLOOR_ENVS.map((name) => process.env[name]);
  try {
    for (const name of FLOOR_ENVS) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    let loaded!: Loaded;
    jest.isolateModules(() => {
      const search = jest.requireActual('../config/search');
      const resolve = jest.requireActual('../config/resolve');
      const predicates = jest.requireActual('../utils/searchPredicates');
      loaded = {
        searchFloor: search.searchConfig.idPrefixMinLength,
        resolveFloor: resolve.resolveConfig.shortIdMinLength,
        looksLikeId: predicates.looksLikeId,
      };
    });
    return loaded;
  } finally {
    FLOOR_ENVS.forEach((name, i) => {
      const prior = saved[i];
      if (prior === undefined) delete process.env[name];
      else process.env[name] = prior;
    });
  }
}

describe('Command backend short-id floors read through shortIdFloorFromEnv', () => {
  it.each(ENV_SETTINGS)('env %p: search and resolve floors equal shortIdFloorFromEnv', (value) => {
    const { searchFloor, resolveFloor } = loadFresh(value);
    expect(searchFloor).toBe(shortIdFloorFromEnv(value));
    expect(resolveFloor).toBe(shortIdFloorFromEnv(value));
  });

  it.each(['0', '-1'])('env %p: floor stays at the default, so short hex is not id-shaped', (value) => {
    const { looksLikeId } = loadFresh(value);
    expect(looksLikeId('a')).toBe(false);
    expect(looksLikeId('abcdef')).toBe(false);
    expect(looksLikeId('abcdef12')).toBe(true);
  });

  it('env "6": a 6-hex prefix is id-shaped, 5 is not', () => {
    const { looksLikeId } = loadFresh('6');
    expect(looksLikeId('abcdef')).toBe(true);
    expect(looksLikeId('abcde')).toBe(false);
  });
});

describe('shortIdFloorFromEnv', () => {
  it.each([
    [undefined, SHORT_ID_MIN_LENGTH],
    ['', SHORT_ID_MIN_LENGTH],
    ['0', SHORT_ID_MIN_LENGTH],
    ['-1', SHORT_ID_MIN_LENGTH],
    ['6.5', SHORT_ID_MIN_LENGTH],
    ['abc', SHORT_ID_MIN_LENGTH],
    ['12abc', SHORT_ID_MIN_LENGTH],
    ['6', 6],
    ['12', 12],
  ])('%p -> %p', (raw, expected) => {
    expect(shortIdFloorFromEnv(raw)).toBe(expected);
  });
});
