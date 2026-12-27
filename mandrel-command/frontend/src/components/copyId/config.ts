/**
 * CopyProjectId configuration — the named home for every tunable of the project-id
 * display + copy control (house rule: configs, not hardcoded values).
 */
export const COPY_ID_CONFIG = {
  /** Leading characters of the UUID shown in the compact (card) form — the "id8". */
  shortLength: 8,
  /** How long the "Copied" confirmation stays visible before reverting to "Copy". */
  feedbackMs: 2000,
  /** Visible labels for the copy button states. */
  labels: { idle: 'Copy', copied: 'Copied', failed: 'Copy failed' },
  /** Label shown beside the full id on the detail page. */
  detailLabel: 'Project ID',
  /** What the id is for — shown next to the detail label so a user knows why they want it. */
  detailHint: 'use as X-Mandrel-Project or projectId',
} as const;

/** The compact id8 form of a UUID. */
export const shortId = (id: string): string => id.slice(0, COPY_ID_CONFIG.shortLength);
