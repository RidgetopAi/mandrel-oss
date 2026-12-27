/**
 * Human title for a titleless record (a context): its first TITLE_CLIP_CHARS characters,
 * whitespace-collapsed. The ellipsis marks a cut — it is appended ONLY when text was
 * actually dropped, so a short content is not made to look truncated.
 */
export const TITLE_CLIP_CHARS = 60;

export function clipTitle(content: string): string {
  const flat = content.replace(/\s+/g, ' ');
  return flat.length > TITLE_CLIP_CHARS ? `${flat.slice(0, TITLE_CLIP_CHARS)}…` : flat;
}
