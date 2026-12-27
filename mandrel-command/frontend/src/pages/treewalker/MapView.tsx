/**
 * MapView — the Map tab: every branch as a line off the handoff trunk, milestones as
 * stations, the unbranched share stated beneath. All layout is the pure `map.ts`; this file
 * only renders it. The plot scrolls inside its own box. Colour is token-only: a branch's
 * token name comes from the layout and reaches CSS as a custom property.
 */
import React from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { cx } from '../../components/ui';
import type { BranchSummary, TrunkTimeline, UnbranchedShare } from '../../api/domains/treewalker';
import { MAP_CONFIG as C, MAP_SCOPE_ALL, URL_PARAMS } from './config';
import { storyTo } from './links';
import { useTreeWalkerBranchesByIds } from './hooks';
import { checkedIds, makePrimary, parseWith } from './selection';
import type { UsePageProject } from '../../hooks/usePageProject';
import { buildMap, unbranchedStrip } from './map';
import styles from './Map.module.css';

export interface MapViewProps {
  branches: BranchSummary[] | undefined;
  trunk: TrunkTimeline | undefined;
  sinceDays: number | undefined;
  unbranched: UnbranchedShare | undefined;
  unavailable: boolean;
  isLoading: boolean;
  /** The window's right edge; injectable so tests and walkthroughs are deterministic. */
  now?: number;
  /** The selected branch's spine id (the page's anchor), or null/undefined when none. */
  anchorId?: string | null;
  /** The page's project and read scope — used to fetch chosen branches the served list lacks. */
  projectId?: string;
  scope?: UsePageProject['scope'];
}

/** Click an extra: it becomes the primary (anchor) and the old primary moves into `with`; the set is unchanged. */
const primaryTo = (current: URLSearchParams, id: string) => {
  const next = new URLSearchParams(current);
  const sel = makePrimary(
    { anchor: current.get(URL_PARAMS.anchor), extras: parseWith(current.get(URL_PARAMS.with)) },
    id,
    Number.MAX_SAFE_INTEGER,
  );
  next.set(URL_PARAMS.anchor, sel.anchor as string);
  if (sel.extras.length > 0) next.set(URL_PARAMS.with, sel.extras.join(','));
  else next.delete(URL_PARAMS.with);
  return { search: `?${next.toString()}` };
};

/** The toggle's target: keeps every other param, sets/clears the scope. */
const scopeTo = (current: URLSearchParams, selectedOnly: boolean) => {
  const next = new URLSearchParams(current);
  if (selectedOnly) next.delete(URL_PARAMS.mapScope);
  else next.set(URL_PARAMS.mapScope, MAP_SCOPE_ALL);
  return { search: `?${next.toString()}` };
};

const colorStyle = (colorVar: string): React.CSSProperties =>
  ({ '--branch': `var(${colorVar})` }) as React.CSSProperties;

/** The live content width of an element, re-measured on resize. 0 until the first measure. */
function useElementWidth(ref: React.RefObject<HTMLElement>, active: boolean): number {
  const [width, setWidth] = React.useState(0);
  React.useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const measure = () => setWidth(el.clientWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref, active]);
  return width;
}

export const MapView: React.FC<MapViewProps> = ({ branches, trunk, sinceDays, unbranched, unavailable, isLoading, now, anchorId: anchorProp, projectId, scope }) => {
  const [params] = useSearchParams();
  const anchorId = params.get(URL_PARAMS.anchor) ?? anchorProp ?? null;
  const extraIds = React.useMemo(() => parseWith(params.get(URL_PARAMS.with)).filter((x) => x !== anchorId), [params, anchorId]);
  const chosenIds = React.useMemo(() => checkedIds({ anchor: anchorId, extras: extraIds }), [anchorId, extraIds]);
  // Chosen branches the served list lacks (searched for, pinned, older than the window) are fetched by id.
  const missingIds = React.useMemo(
    () => (branches ? chosenIds.filter((id) => !branches.some((b) => b.spineId === id)) : []),
    [branches, chosenIds],
  );
  const fetched = useTreeWalkerBranchesByIds(missingIds, projectId, scope ?? (() => ({})) as UsePageProject['scope']);
  const pool = React.useMemo(
    () => (branches ? [...branches, ...fetched.branches.filter((f) => !branches.some((b) => b.spineId === f.spineId))] : undefined),
    [branches, fetched.branches],
  );
  const anchored = !!anchorId && !!pool?.some((b) => b.spineId === anchorId);
  // The effective scope: with a branch selected the Map shows it alone unless `all` opts out.
  const selectedOnly = anchored && params.get(URL_PARAMS.mapScope) !== MAP_SCOPE_ALL;
  const scrollRef = React.useRef<HTMLDivElement>(null);
  const hasPlot = !unavailable && !isLoading && !!branches;
  const isExtra = (id: string) => extraIds.includes(id);
  const availableWidth = useElementWidth(scrollRef, hasPlot);
  const shown = React.useMemo(
    () => (selectedOnly && anchored ? pool?.filter((b) => chosenIds.includes(b.spineId)) : branches),
    [branches, pool, selectedOnly, anchored, chosenIds],
  );
  // The window's right edge is fixed per data load, so a re-render never shifts the scale.
  const edge = React.useMemo(() => now ?? Date.now(), [now, branches, sinceDays]); // eslint-disable-line react-hooks/exhaustive-deps
  const map = React.useMemo(
    () => (shown && sinceDays ? buildMap({ branches: shown, trunk, sinceDays, now: edge, availableWidth, selectedOnly }) : null),
    [shown, trunk, sinceDays, edge, availableWidth, selectedOnly],
  );

  if (unavailable) return <div className={styles.empty} data-testid="tw-map">{C.unavailableText}</div>;
  if (isLoading || fetched.isLoading || !map || !branches) return <div className={styles.empty} data-testid="tw-map">{C.loadingText}</div>;
  const strip = unbranched ? unbranchedStrip(unbranched) : null;

  return (
    <div className={styles.map} data-testid="tw-map">
      <div className={styles.scope} role="group" aria-label={C.scopeToggleLabel} data-testid="tw-map-scope">
        {([[false, C.scopeAllLabel], [true, C.scopeSelectedLabel]] as const).map(([only, label]) => (
          <Link
            key={label}
            className={cx(styles.scopeOption, selectedOnly === only && styles.scopeActive)}
            to={scopeTo(params, only)}
            replace
            aria-current={selectedOnly === only ? 'true' : undefined}
            data-testid={only ? 'tw-map-scope-selected' : 'tw-map-scope-all'}
          >
            {label}
          </Link>
        ))}
      </div>
      <div className={styles.scroller} ref={scrollRef} data-testid="tw-map-scroll" tabIndex={0} role="region" aria-label="Branch map plot">
        <svg className={styles.plot} width={map.width} height={map.height} viewBox={`0 0 ${map.width} ${map.height}`} role="group" aria-label="Branches against the handoff trunk">
          {map.ticks.map((t) => (
            <g key={t.at} data-testid="tw-map-tick">
              <line className={styles.tickLine} x1={t.x} x2={t.x} y1={0} y2={map.height - C.padBottomPx + 8} />
              <text className={styles.tickText} x={t.x + 4} y={map.height - 12}>{t.label}</text>
            </g>
          ))}

          {map.branches.map((b) => (
            <g key={`c-${b.spineId}`} className={styles.connectors} style={colorStyle(b.colorVar)}>
              {b.connectors.map((k, i) => (
                <line key={i} x1={k.x} x2={k.x} y1={k.y0} y2={k.y1} data-testid="tw-map-connector" />
              ))}
            </g>
          ))}

          <g data-testid="tw-map-trunk">
            <line className={styles.trunkLine} x1={map.trunk.x0} x2={map.trunk.x1} y1={map.trunk.y} y2={map.trunk.y} />
            {map.trunk.ticks.map((t) => (
              <line key={t.id} className={styles.trunkTick} x1={t.x} x2={t.x} y1={map.trunk.y - 5} y2={map.trunk.y + 5} />
            ))}
            <text className={styles.trunkCount} x={map.trunk.x0} y={map.trunk.y + 22} data-testid="tw-map-trunk-count">
              trunk · {map.trunk.countLabel}
            </text>
            {map.trunk.head && (
              <g data-testid="tw-map-here" transform={`translate(${map.trunk.head.x} ${map.trunk.y})`}>
                <circle className={styles.here} r={7} />
                {!anchored && <text className={styles.hereText} x={-10} y={-12} textAnchor="end">{map.trunk.head.label}</text>}
              </g>
            )}
          </g>

          {map.branches.map((b) => (
            <Link
              key={b.spineId}
              to={anchored && isExtra(b.spineId) ? primaryTo(params, b.spineId) : storyTo(params, b.spineId)}
              aria-label={`Open ${b.name} in Story — ${b.members} members, ${b.id8}`}
              data-testid="tw-map-branch"
              data-spine-id={b.spineId}
              data-row={b.row}
              {...(anchored ? (b.spineId === anchorId ? { 'data-selected': 'true' } : isExtra(b.spineId) ? { 'data-extra': 'true' } : { 'data-dimmed': 'true' }) : {})}
            >
              <g
                className={cx(styles.branch, b.open && styles.open, anchored && b.spineId === anchorId && styles.selected)}
                style={{ ...colorStyle(b.colorVar), ...(anchored && b.spineId !== anchorId && !isExtra(b.spineId) ? { opacity: C.dimmedOpacity } : {}) }}
              >
                <title>{b.name}</title>
                <line className={styles.hit} x1={b.x0} x2={b.x1} y1={b.y} y2={b.y} />
                <line className={styles.line} x1={b.x0} x2={b.x1} y1={b.y} y2={b.y} />
                <circle className={styles.end} cx={b.x0} cy={b.y} r={3} />
                <circle className={styles.end} cx={b.x1} cy={b.y} r={3} />
                <text
                  className={styles.label}
                  x={b.label.align === 'end' ? b.label.right : b.label.x}
                  y={b.label.y}
                  textAnchor={b.label.align}
                  data-testid="tw-map-label"
                  data-align={b.label.align}
                >
                  {b.label.text}
                </text>
                {anchored && b.spineId === anchorId && (
                  <text
                    className={styles.hereText}
                    x={b.x1 + 8}
                    y={b.y + 4}
                    data-testid="tw-map-branch-here"
                  >
                    {C.youAreHereLabel}
                  </text>
                )}
                {b.stations.map((s) => (
                  <g key={s.id} transform={`translate(${s.x} ${s.y})`} data-testid="tw-map-station">
                    <title>{s.title}</title>
                    <rect className={styles.station} x={-5} y={-5} width={10} height={10} transform="rotate(45)" />
                  </g>
                ))}
              </g>
            </Link>
          ))}
        </svg>
      </div>
      {map.branches.length === 0 && <div className={styles.empty}>{C.emptyText}</div>}
      {strip && (
        <div className={styles.strip} data-testid="tw-map-unbranched">
          <span className={styles.stripText}>{strip.text}</span>
          {strip.pct !== null && (
            <span className={styles.stripBar} aria-hidden="true">
              <span className={styles.stripFill} style={{ width: `${strip.pct}%` }} />
            </span>
          )}
        </div>
      )}
    </div>
  );
};

export default MapView;
