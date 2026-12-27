/**
 * Tag caps (length 50, count 20) as enforced by the Command backend's CreateContextSchema.
 * The numbers are written out here on purpose: the test must fail if the shared
 * declaration in @mandrel/contracts moves, not follow it.
 */
import { CreateContextSchema } from '../validation/schemas';

const parse = (tags: string[]) =>
  CreateContextSchema.safeParse({ content: 'tag cap probe content', type: 'code', tags }).success;
const manyTags = (n: number) => Array.from({ length: n }, (_, i) => `t${i}`);

describe('tag caps through CreateContextSchema (backend)', () => {
  it('accepts a 50-character tag', () => {
    expect(parse(['a'.repeat(50)])).toBe(true);
  });
  it('rejects a 51-character tag', () => {
    expect(parse(['a'.repeat(51)])).toBe(false);
  });
  it('accepts 20 tags', () => {
    expect(parse(manyTags(20))).toBe(true);
  });
  it('rejects 21 tags', () => {
    expect(parse(manyTags(21))).toBe(false);
  });
  it('accepts an 11-tag record (the old hand-typed cap was 10)', () => {
    expect(parse(manyTags(11))).toBe(true);
  });
});
