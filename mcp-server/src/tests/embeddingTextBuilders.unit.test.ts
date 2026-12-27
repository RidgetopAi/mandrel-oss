/**
 * EMBEDDING TEXT BUILDERS: committed-literal pin.
 *
 * buildContextEmbeddingText / extractContextTitle / buildDecisionEmbeddingText decide what
 * the embedder sees, and contextEmbedHash hashes the same text. They live in
 * services/embedding/ (so services never import handlers); the handlers re-export them.
 * These literals were measured against the pre-move handler definitions, so a drift in the
 * text (a different cut, separator or bound) fails here rather than silently re-embedding.
 */
import { describe, test, expect } from 'vitest';

import {
  buildContextEmbeddingText,
  extractContextTitle,
} from '../services/embedding/contextEmbeddingText.js';
import { buildDecisionEmbeddingText } from '../services/embedding/decisionEmbeddingText.js';
import * as contextHandler from '../handlers/context.js';
import * as decisionHandler from '../handlers/decisions.js';
import { EMBEDDING_MAX_TEXT_LENGTH } from '../config/embeddingConfig.js';

describe('handler re-exports are the same functions', () => {
  test('context handler', () => {
    expect(contextHandler.buildContextEmbeddingText).toBe(buildContextEmbeddingText);
    expect(contextHandler.extractContextTitle).toBe(extractContextTitle);
  });
  test('decision handler', () => {
    expect(decisionHandler.buildDecisionEmbeddingText).toBe(buildDecisionEmbeddingText);
  });
});

describe('extractContextTitle', () => {
  test('markdown heading', () => {
    expect(extractContextTitle('## Heading Title\nbody text')).toBe('Heading Title');
  });
  test('bold title', () => {
    expect(extractContextTitle('**Bold Title** and more')).toBe('Bold Title');
  });
  test('first line when 10-100 chars and not sentence-terminated', () => {
    expect(extractContextTitle('A plain first line\nsecond line')).toBe('A plain first line');
  });
  test('sentence-terminated first line falls back to the first 50 chars, right-trimmed', () => {
    expect(extractContextTitle('This is a full sentence that ends here.\nmore')).toBe(
      'This is a full sentence that ends here.\nmore',
    );
    expect(extractContextTitle('x'.repeat(49) + ' ' + 'y'.repeat(70))).toBe('x'.repeat(49));
  });
});

describe('buildContextEmbeddingText', () => {
  test('heading title, tags', () => {
    expect(buildContextEmbeddingText('note', ['a', 'b'], '# Title\nbody')).toBe(
      'Type: note\nTags: a, b\nTitle\n# Title\nbody',
    );
  });
  test('empty tags omit the Tags line', () => {
    expect(buildContextEmbeddingText('code', [], 'A plain first line\nrest')).toBe(
      'Type: code\nA plain first line\nA plain first line\nrest',
    );
  });
  test('bold title', () => {
    expect(buildContextEmbeddingText('note', [], '**Bold** tail')).toBe(
      'Type: note\nBold\n**Bold** tail',
    );
  });
  test('content is cut at exactly 1000 characters', () => {
    const content = 'a'.repeat(1500);
    const out = buildContextEmbeddingText('note', [], content);
    expect(out).toBe(`Type: note\n${'a'.repeat(50)}\n${'a'.repeat(1000)}`);
    expect(out.endsWith('a'.repeat(1000))).toBe(true);
    expect(out.length).toBe('Type: note\n'.length + 50 + 1 + 1000);
  });
});

describe('buildDecisionEmbeddingText', () => {
  test('full record, in field order', () => {
    expect(
      buildDecisionEmbeddingText({
        decisionType: 'security',
        tags: ['x', 'y'],
        title: 'T',
        description: 'D',
        rationale: 'R',
        problemStatement: 'P',
        successCriteria: 'S',
      }),
    ).toBe('Type: security\nTags: x, y\nT\nD\nR\nP\nS');
  });
  test('null and empty fields are dropped, whitespace trimmed', () => {
    expect(
      buildDecisionEmbeddingText({
        decisionType: null,
        tags: [],
        title: '  T  ',
        description: '',
        rationale: null,
        problemStatement: undefined,
        successCriteria: '   ',
      }),
    ).toBe('T');
    expect(buildDecisionEmbeddingText({})).toBe('');
  });
  test('joined text over the embedder maximum is bounded to it', () => {
    const out = buildDecisionEmbeddingText({
      title: 'T',
      description: 'd'.repeat(6000),
      rationale: 'r'.repeat(6000),
    });
    expect(out.length).toBe(EMBEDDING_MAX_TEXT_LENGTH);
    expect(out).toBe(('T\n' + 'd'.repeat(6000) + '\n' + 'r'.repeat(6000)).slice(0, EMBEDDING_MAX_TEXT_LENGTH));
  });
});
