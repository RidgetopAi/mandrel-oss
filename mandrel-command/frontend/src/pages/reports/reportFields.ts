import type { Context } from '../../types/context';
import { REPORTS_CONFIG } from './config';

type Meta = Record<string, unknown>;
const meta = (c: Context): Meta => (c.metadata ?? {}) as Meta;
const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim() ? v.trim() : undefined;

/** metadata.title, else the content's first non-blank line with leading #'s removed. */
export function reportTitle(c: Context): string {
  const fromMeta = str(meta(c).title);
  if (fromMeta) return fromMeta;
  const first = (c.content ?? '').split('\n').find((l) => l.trim() !== '') ?? '';
  return first.replace(/^\s*#+\s*/, '').trim() || REPORTS_CONFIG.untitledLabel;
}

export const reportSource = (c: Context): string | undefined => str(meta(c).source);
export const isUnread = (c: Context): boolean => !str(meta(c).readAt);

/** metadata.links as {url,label}; accepts strings or {url|href, label|title}. */
export function reportLinks(c: Context): { url: string; label: string }[] {
  const raw = meta(c).links;
  if (!Array.isArray(raw)) return [];
  const out: { url: string; label: string }[] = [];
  for (const item of raw) {
    const o = (typeof item === 'string' ? { url: item } : item) as Meta | null;
    const url = str(o?.url) ?? str(o?.href);
    if (!url || !/^https?:\/\//i.test(url)) continue; // never render a non-http(s) href
    out.push({ url, label: str(o?.label) ?? str(o?.title) ?? url });
  }
  return out;
}
