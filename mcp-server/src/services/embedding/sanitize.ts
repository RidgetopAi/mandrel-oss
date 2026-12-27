/**
 * Embedder input sanitization.
 *
 * THE DEFECT: `validateInput` rejects any C0 control character other than \t \n \r, and
 * content pasted from a terminal carries ANSI escapes (ESC = U+001B). Measured on prod
 * 2026-11-21: all 8 contexts with a NULL `embedding_gemma` contained U+001B and nothing
 * else outside the allowed set, so each one threw before the model was ever called — and
 * the re-embed sweep retried all 8 every 15 minutes (32 ERROR lines/hour).
 *
 * THE FIX: the text handed to the embedder is normalized here, at the one choke point
 * (EmbeddingService.generateEmbedding). Stored content is never touched — this only shapes
 * the embedder's INPUT.
 *   1. ANSI escape sequences are removed whole (CSI `ESC [ … final`, OSC `ESC ] … BEL|ST`,
 *      and two-byte `ESC x`), so `ESC[31m` does not leave `[31m` behind as noise tokens.
 *   2. Any remaining rejected control character becomes a space.
 * \t \n \r are kept: the validator accepts them and they carry structure.
 */

/** The control characters the embedder path rejects. Single source for validation.ts too. */
export const EMBEDDER_REJECTED_CONTROL_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;

// CSI = ESC [ params [0-9;?]* final [@-~]. Known limit: `ESC[Hello` reads as cursor-home
// (`ESC[H`) + "ello" — that IS a valid CSI, so it cannot be distinguished. Embedder text only.
const ANSI_SEQUENCE = /\x1B\[[0-9;?]*[@-~]|\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)|\x1B[@-Z\\-_]/g;
const REJECTED_GLOBAL = new RegExp(EMBEDDER_REJECTED_CONTROL_CHARS.source, 'g');

/** Return `text` with ANSI sequences removed and other rejected control chars replaced by a space. */
export function sanitizeForEmbedding(text: string): string {
  if (typeof text !== 'string') return text;
  return text.replace(ANSI_SEQUENCE, '').replace(REJECTED_GLOBAL, ' ');
}
