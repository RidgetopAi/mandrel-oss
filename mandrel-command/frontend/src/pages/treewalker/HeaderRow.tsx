/**
 * HeaderRow — the one compact row above the tabs: the TreeWalker title and project, a branch
 * picker PANEL over the served branch list (search, time range, Pinned section, checkbox + pin +
 * name per row, "N of M" when capped; clicking a name re-anchors the walk, ticking several sets `with`) and the Jump to trunk / Only trusted controls. It wraps on
 * a narrow screen. Colour is token-only.
 */
import { queryKeys } from '../../lib/queryKeys';
import React, { useEffect, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from '../../api';
import type { UsePageProject } from '../../hooks/usePageProject';
import { cx } from '../../components/ui';
import type { BranchSummary } from '../../api/domains/treewalker';
import { truncateTitle } from './parts';
import { HEADER_CONFIG as H, TREEWALKER_CONFIG, BRANCH_RANGES, BRANCH_SEARCH_DEBOUNCE_MS, DEFAULT_BRANCH_RANGE_DAYS, multiSelectMax } from './config';
import { useTreeWalkerBranches } from './hooks';
import { checkedIds, makePrimary, toggleChecked, type BranchSelection } from './selection';
import { TreeIcon, TrunkIcon, ClockIcon } from './icons';
import styles from './TreeWalker.module.css';

export interface HeaderRowProps {
  projectName: string | undefined;
  /** The page's project and its scope() — the picker asks the branch list itself. */
  projectId: string | undefined;
  scope: UsePageProject['scope'];
  /** The range (days) from the URL `since`; undefined = today's default. */
  sinceDays: number | undefined;
  onSinceChange: (days: number) => void;
  /** The primary branch (URL `anchor`), when the URL names one. */
  anchorId: string | null;
  /** The extras (URL `with`). */
  extraIds: string[];
  /** Label of the walked branch, for when the anchor is not in the list. */
  currentLabel: string | undefined;
  onSelectionChange: (selection: BranchSelection) => void;
  onlyProven: boolean;
  onToggleOnlyProven: () => void;
  onJumpToTrunk: () => void;
  /** No thread loaded: the controls that need one are inert. */
  disabled: boolean;
  /** Extra gate for the jump control only: no trunk head exists to jump to. */
  jumpDisabled: boolean;
}

export const HeaderRow: React.FC<HeaderRowProps> = ({
  projectName,
  projectId,
  scope,
  sinceDays,
  onSinceChange,
  anchorId,
  extraIds,
  currentLabel,
  onSelectionChange,
  onlyProven,
  onToggleOnlyProven,
  onJumpToTrunk,
  disabled,
  jumpDisabled,
}) => {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  useEffect(() => {
    const t = setTimeout(() => setQ(text.trim()), BRANCH_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [text]);

  const { branches, total, isLoading } = useTreeWalkerBranches(projectId, scope, { q, sinceDays });
  const qc = useQueryClient();
  const pinMutation = useMutation({
    mutationFn: ({ id, pin }: { id: string; pin: boolean }) =>
      pin ? api.treewalker.pin(id, scope()) : api.treewalker.unpin(id, scope()),
    onSuccess: () => qc.invalidateQueries({ queryKey: queryKeys.treewalker.branchesAll() }),
  });

  const list = branches ?? [];
  const selection: BranchSelection = { anchor: anchorId, extras: extraIds };
  const checked = checkedIds(selection);
  const atLimit = checked.length >= multiSelectMax;
  const capped = total != null && total > list.length;
  const pinned = list.filter((b) => b.pinned);
  const others = list.filter((b) => !b.pinned);
  const rangeDays = sinceDays ?? DEFAULT_BRANCH_RANGE_DAYS;
  const anchorBranch = list.find((b) => b.spineId === anchorId);
  const triggerLabel = anchorBranch
    ? anchorBranch.named
      ? anchorBranch.name
      : truncateTitle(anchorBranch.name, TREEWALKER_CONFIG.branchTitleMaxChars)
    : isLoading
      ? H.loadingOption
      : currentLabel ?? H.currentOption;

  const row = (b: BranchSummary) => {
    const isChecked = checked.includes(b.spineId);
    return (
      <li key={b.spineId} className={styles.pickRow} data-testid="tw-branch-row" data-spine-id={b.spineId}>
        <input
          type="checkbox"
          aria-label={`${H.checkLabel}: ${b.name}`}
          data-testid="tw-branch-check"
          checked={isChecked}
          disabled={!isChecked && atLimit}
          onChange={() => onSelectionChange(toggleChecked(selection, b.spineId, multiSelectMax))}
        />
        <button
          type="button"
          className={cx(styles.pickPin, b.pinned && styles.pickPinOn)}
          aria-pressed={b.pinned}
          aria-label={`${b.pinned ? H.unpinLabel : H.pinLabel}: ${b.name}`}
          data-testid="tw-branch-pin"
          onClick={() => pinMutation.mutate({ id: b.spineId, pin: !b.pinned })}
        >
          {b.pinned ? '★' : '☆'}
        </button>
        <button
          type="button"
          className={cx(styles.pickName, b.spineId === anchorId && styles.pickNameOn)}
          data-testid="tw-branch-name"
          onClick={() => onSelectionChange(makePrimary(selection, b.spineId, multiSelectMax))}
        >
          {b.named ? b.name : truncateTitle(b.name, TREEWALKER_CONFIG.branchTitleMaxChars)}
        </button>
        <span className={styles.pickMeta}>{b.members}</span>
        <span className={styles.pickMeta}>{b.lastActiveAt.slice(0, 10)}</span>
        {b.open && (
          <span className={styles.pickOpen} data-testid="tw-branch-open">
            {H.openMarker}
          </span>
        )}
      </li>
    );
  };

  return (
    <div className={styles.headerRow} data-testid="tw-header">
      <div className={styles.headTitle}>
        <TreeIcon size={18} className={styles.headIco} />
        <h2 className={styles.title}>TreeWalker</h2>
        {projectName && <span className={styles.headNote}>{projectName}</span>}
      </div>

      <div className={styles.branchPick}>
        <button
          type="button"
          className={cx(styles.select, styles.pickTrigger)}
          data-testid="tw-branch-select"
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-label={H.selectLabel}
          onClick={() => setOpen((v) => !v)}
          onKeyDown={(e) => e.key === 'Escape' && setOpen(false)}
        >
          {triggerLabel}
          {checked.length > 1 ? ` · ${checked.length}` : ''}
        </button>
        {open && (
          <div
            className={styles.pickPanel}
            role="dialog"
            aria-label={H.selectLabel}
            data-testid="tw-branch-panel"
            onKeyDown={(e) => e.key === 'Escape' && setOpen(false)}
          >
            <div className={styles.pickTop}>
              <input
                type="search"
                className={styles.select}
                data-testid="tw-branch-search"
                aria-label={H.searchLabel}
                placeholder={H.searchPlaceholder}
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
              <select
                className={styles.select}
                data-testid="tw-branch-range"
                aria-label={H.rangeLabel}
                value={rangeDays}
                onChange={(e) => onSinceChange(Number(e.target.value))}
              >
                {BRANCH_RANGES.map((r) => (
                  <option key={r.days} value={r.days}>
                    {r.label}
                  </option>
                ))}
              </select>
            </div>
            {atLimit && (
              <div className={styles.pickLimit} data-testid="tw-branch-limit">
                {H.limitNote.replace('{max}', String(multiSelectMax))}
              </div>
            )}
            {pinned.length > 0 && (
              <section data-testid="tw-branch-pinned">
                <h3 className={styles.pickHeading}>{H.pinnedHeading}</h3>
                <ul className={styles.pickList}>{pinned.map(row)}</ul>
              </section>
            )}
            <section data-testid="tw-branch-all">
              <h3 className={styles.pickHeading}>{H.allHeading}</h3>
              <ul className={styles.pickList}>{others.map(row)}</ul>
              {!isLoading && list.length === 0 && <div className={styles.pickEmpty}>{q ? H.noMatches : H.noBranchesOption}</div>}
            </section>
          </div>
        )}
      </div>
      {capped && (
        <span className={styles.cappedNote} data-testid="tw-branches-count">
          {H.cappedNote.replace('{shown}', String(list.length)).replace('{total}', String(total))}
        </span>
      )}

      <div className={styles.headControls}>
        <button type="button" className={styles.btn} onClick={onJumpToTrunk} disabled={disabled || jumpDisabled}>
          <TrunkIcon size={15} />
          {H.jumpLabel}
        </button>
        <button
          type="button"
          className={cx(styles.btn, onlyProven && styles.btnActive)}
          onClick={onToggleOnlyProven}
          disabled={disabled}
          aria-pressed={onlyProven}
        >
          <ClockIcon size={15} />
          {H.trustedLabel}
        </button>
      </div>
    </div>
  );
};

export default HeaderRow;
