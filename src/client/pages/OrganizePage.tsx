import { useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  CircleAlert,
  FolderInput,
  Loader2,
  Play,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  Undo2
} from "lucide-react";
import type {
  LibraryStats,
  OrganizeApplyStatus,
  OrganizeCrossCheckResult,
  OrganizeRunSummary,
  OrganizeUndoResult,
  OrganizePlan,
  OrganizeTrashResult
} from "../../shared/types";
import { api, ApiError } from "../api";
import { ActionProgress, DeterminateProgress, EmptyState, PathDiff, StatusPill } from "../components/common";
import { isTrackKeepManaged, pluralize } from "../lib/format";
import { withSuggestedTrashCandidates } from "../lib/organize-collisions";
import {
  ChangeDetails,
  ChangeFilterBar,
  changeKindLabel,
  countOrganizeChangeFilters,
  CrossCheckBadge,
  OrganizeHistory,
  organizeItemMatchesChangeFilter,
  organizeItemMatchesText,
  type OrganizeChangeFilter
} from "./organize-review";
import { CollisionCandidates } from "./organize/collision-candidates";
import { SpotifyMetadataResolver } from "./organize/spotify-resolver";
import {
  applyRunLabel,
  countOrganizePreviewFilters,
  organizeChangeLabel,
  organizeMetadataSourceLabel,
  organizeNavidromeDiagnosticLabel,
  organizePreviewEmptyDescription,
  organizePreviewEmptyTitle,
  organizePreviewFilters,
  organizePreviewItemMatchesFilter,
  organizePreviewPageSize,
  pruneSelectedTrashCandidates,
  selectedOrganizeTrashSelections,
  selectOrganizeFilterAfterRefresh,
  summarizeChangeKinds,
  workflowBlockerSummary,
  type OrganizePreviewFilter
} from "./organize/preview";

const crossCheckBatchSize = 20;
const applyStatusPollMs = 1000;

export function OrganizePage({ stats, onChanged }: { stats: LibraryStats | null; onChanged: () => Promise<void> }) {
  const [plan, setPlan] = useState<OrganizePlan | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [applyErrors, setApplyErrors] = useState<string[]>([]);
  const [organizeFilter, setOrganizeFilter] = useState<OrganizePreviewFilter>("attention");
  const [pageIndex, setPageIndex] = useState(0);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [applyBusy, setApplyBusy] = useState(false);
  const [applyProgress, setApplyProgress] = useState<OrganizeApplyStatus | null>(null);
  const [trashBusyKey, setTrashBusyKey] = useState<string | null>(null);
  const [selectedTrashCandidates, setSelectedTrashCandidates] = useState<Record<string, string>>({});
  const [changeFilter, setChangeFilter] = useState<OrganizeChangeFilter>("all");
  const [textFilter, setTextFilter] = useState("");
  const [runs, setRuns] = useState<OrganizeRunSummary[]>([]);
  const [lastRunId, setLastRunId] = useState<string | null>(null);
  const [crossCheckProgress, setCrossCheckProgress] = useState<{ done: number; total: number } | null>(null);
  const crossCheckStop = useRef(false);
  const mounted = useRef(true);
  const previewRequestId = useRef(0);
  const lastScanFinishedAtRef = useRef<string | null | undefined>(undefined);
  const workflow = stats?.workflow;
  const lastScanFinishedAt = stats?.lastScanFinishedAt ?? null;
  const workflowSummary = workflowBlockerSummary(workflow);
  const organizeItems = plan?.items || [];
  const filterCounts = useMemo(() => countOrganizePreviewFilters(organizeItems), [organizeItems]);
  const visibleOrganizeFilters = useMemo(
    () => organizePreviewFilters.filter((filter) => {
      if (filter.id === "trackkeep") {
        return filterCounts.trackkeep > 0;
      }

      if (filter.id === "navidrome-unmatched") {
        return filterCounts["navidrome-unmatched"] > 0;
      }

      return true;
    }),
    [filterCounts]
  );
  const primaryOrganizeFilters = visibleOrganizeFilters.filter((filter) => ["attention", "metadata-review", "ready", "all"].includes(filter.id));
  const secondaryOrganizeFilters = visibleOrganizeFilters.filter((filter) => !primaryOrganizeFilters.includes(filter));
  const secondaryFilterSelected = secondaryOrganizeFilters.some((filter) => filter.id === organizeFilter);
  const statusItems = useMemo(
    () => organizeItems.filter((item) => organizePreviewItemMatchesFilter(item, organizeFilter) && organizeItemMatchesText(item, textFilter)),
    [organizeFilter, organizeItems, textFilter]
  );
  const changeCounts = useMemo(() => countOrganizeChangeFilters(statusItems), [statusItems]);
  const filteredItems = useMemo(
    () => statusItems.filter((item) => organizeItemMatchesChangeFilter(item, changeFilter)),
    [changeFilter, statusItems]
  );
  // Apply acts on what the reviewer is looking at: every ready item that passes the current filters.
  const readyInView = useMemo(() => filteredItems.filter((item) => item.status === "ready"), [filteredItems]);
  const applyingSubset = Boolean(plan) && readyInView.length !== plan?.summary.ready;
  const uncheckedInView = useMemo(
    () => filteredItems.filter((item) => item.targetRelativePath && item.status !== "same" && !item.crossCheck),
    [filteredItems]
  );
  const selectedTrashSelections = useMemo(
    () => selectedOrganizeTrashSelections(organizeItems, selectedTrashCandidates),
    [organizeItems, selectedTrashCandidates]
  );
  const pageCount = Math.max(1, Math.ceil(filteredItems.length / organizePreviewPageSize));
  const currentPage = Math.min(pageIndex, pageCount - 1);
  const pageStart = currentPage * organizePreviewPageSize;
  const pageItems = filteredItems.slice(pageStart, pageStart + organizePreviewPageSize);
  const firstVisibleItem = filteredItems.length === 0 ? 0 : pageStart + 1;
  const lastVisibleItem = Math.min(filteredItems.length, pageStart + pageItems.length);
  const pageRangeLabel =
    filteredItems.length === 0
      ? "0 of 0"
      : `${firstVisibleItem.toLocaleString()}-${lastVisibleItem.toLocaleString()} of ${filteredItems.length.toLocaleString()}`;

  const showPlan = (nextPlan: OrganizePlan) => {
    setPlan(nextPlan);
    setPageIndex(0);
    setOrganizeFilter((current) => selectOrganizeFilterAfterRefresh(current, nextPlan));
    setSelectedTrashCandidates((current) =>
      withSuggestedTrashCandidates(nextPlan.items, pruneSelectedTrashCandidates(nextPlan.items, current))
    );
  };

  const showMutationPlan = (nextPlan: OrganizePlan) => {
    // A completed mutation is authoritative over any older preview still in flight.
    previewRequestId.current += 1;
    setPreviewBusy(false);
    showPlan(nextPlan);
  };

  const load = async ({
    clearNotice = true,
    quick = false,
    resetPlan = false
  }: { clearNotice?: boolean; quick?: boolean; resetPlan?: boolean } = {}) => {
    const requestId = previewRequestId.current + 1;
    previewRequestId.current = requestId;
    setPreviewBusy(true);
    if (resetPlan) {
      setPlan(null);
      setPageIndex(0);
      setSelectedTrashCandidates({});
    }
    if (clearNotice) {
      setNotice(null);
      setApplyErrors([]);
    }

    try {
      const path = quick ? "/organize/preview?quick=1" : `/organize/preview?refresh=${Date.now()}`;
      const nextPlan = await api<OrganizePlan>(path, { method: "POST" });
      if (requestId === previewRequestId.current) {
        showPlan(nextPlan);
        await onChanged();
      }
    } catch (caught) {
      if (requestId === previewRequestId.current) {
        setNotice((caught as Error).message);
      }
    } finally {
      if (requestId === previewRequestId.current) {
        setPreviewBusy(false);
      }
    }
  };

  const loadRuns = async () => {
    try {
      setRuns(await api<OrganizeRunSummary[]>("/organize/runs"));
    } catch {
      // History is optional; the preview still works without it.
    }
  };

  /** Polls the background apply until it finishes, then shows its result and the refreshed preview. */
  const followApply = async (started: OrganizeApplyStatus) => {
    setApplyBusy(true);
    setApplyProgress(started);
    let status = started;
    try {
      while (status.running && mounted.current) {
        await new Promise((resolve) => window.setTimeout(resolve, applyStatusPollMs));
        try {
          status = await api<OrganizeApplyStatus>("/organize/apply/status");
        } catch {
          // A dropped poll is retried; the apply keeps going on the server.
          continue;
        }
        if (status.startedAt !== started.startedAt) {
          // The server restarted mid-apply; the history shows what was moved before it did.
          setNotice("Lost track of the apply. Check Organize history for what was moved.");
          await load({ clearNotice: false, resetPlan: true });
          await loadRuns();
          return;
        }
        setApplyProgress(status);
      }
      if (!mounted.current) {
        return;
      }

      const errorSuffix = status.errors.length ? `, ${status.errors.length} errors` : "";
      setNotice(
        status.error
          ? `Apply stopped: ${status.error.replace(/\.$/, "")}. ${status.moved} moved before it stopped. Preview refreshed.`
          : `${status.moved} moved${errorSuffix}. Preview refreshed.`
      );
      setApplyErrors(status.errors);
      setLastRunId(status.runId);
      await load({ clearNotice: false, resetPlan: true });
      await loadRuns();
    } finally {
      setApplyBusy(false);
      setApplyProgress(null);
    }
  };

  useEffect(() => {
    mounted.current = true;
    void load({ quick: true });
    void loadRuns();
    // Pick up an apply started before this page was opened or reloaded.
    void api<OrganizeApplyStatus>("/organize/apply/status")
      .then((status) => (status.running ? followApply(status) : undefined))
      .catch(() => undefined);
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    const previousScanFinishedAt = lastScanFinishedAtRef.current;
    lastScanFinishedAtRef.current = lastScanFinishedAt;

    if (previousScanFinishedAt === undefined || previousScanFinishedAt === lastScanFinishedAt || !lastScanFinishedAt) {
      return;
    }

    void load({ clearNotice: false, quick: true, resetPlan: true });
  }, [lastScanFinishedAt]);

  const apply = async () => {
    if (!plan || readyInView.length === 0) {
      return;
    }

    const label = applyRunLabel(changeFilter, textFilter, readyInView.length);
    const breakdown = summarizeChangeKinds(readyInView);
    if (!window.confirm(
      `Move and retag ${readyInView.length.toLocaleString()} ${pluralize("file", readyInView.length)} (${breakdown})?\n\n` +
      "The old paths and tags are recorded, so this run can be undone from Organize history."
    )) {
      return;
    }

    setApplyBusy(true);
    previewRequestId.current += 1;
    setPreviewBusy(false);
    setNotice(null);
    setApplyErrors([]);
    setLastRunId(null);
    let started: OrganizeApplyStatus;
    try {
      // The server confirms the reviewed plan and replies at once; the moves run in the background.
      started = await api<OrganizeApplyStatus>("/organize/apply", {
        method: "POST",
        body: JSON.stringify({
          fingerprint: plan.fingerprint,
          label,
          ...(applyingSubset ? { itemIds: readyInView.map((item) => item.id) } : {})
        })
      });
    } catch (caught) {
      // A 409 means the plan changed since it was reviewed; show the refreshed plan instead.
      const changedPlan = caught instanceof ApiError && caught.status === 409
        ? (caught.body as { plan?: OrganizePlan } | null)?.plan
        : undefined;

      if (changedPlan) {
        showMutationPlan(changedPlan);
      }
      setNotice((caught as Error).message);
      setApplyBusy(false);
      return;
    }
    await followApply(started);
  };

  const undoRun = async (run: OrganizeRunSummary) => {
    if (!window.confirm(`Undo "${run.label}"? ${run.undoable.toLocaleString()} ${pluralize("file", run.undoable)} will go back to their old paths and tags.`)) {
      return;
    }

    previewRequestId.current += 1;
    setPreviewBusy(false);
    setNotice(null);
    setApplyErrors([]);
    try {
      const result = await api<OrganizeUndoResult>(`/organize/runs/${encodeURIComponent(run.id)}/undo`, { method: "POST" });
      const errorSuffix = result.errors.length ? `, ${result.errors.length} left in place` : "";
      setNotice(`Undo restored ${result.restored.toLocaleString()} ${pluralize("file", result.restored)}${errorSuffix}.`);
      setApplyErrors(result.errors);
      setRuns(result.runs);
      setLastRunId(null);
      showMutationPlan(result.plan);
      await onChanged();
    } catch (caught) {
      setNotice((caught as Error).message);
    }
  };

  const crossCheck = async () => {
    const pending = uncheckedInView.map((item) => item.id);
    if (pending.length === 0) {
      return;
    }

    crossCheckStop.current = false;
    setCrossCheckProgress({ done: 0, total: pending.length });
    setNotice(null);
    const errors: string[] = [];
    let attempted = 0;
    let checked = 0;
    const tally = { agrees: 0, differs: 0, other: 0 };

    try {
      for (let index = 0; index < pending.length && !crossCheckStop.current; index += crossCheckBatchSize) {
        const batch = pending.slice(index, index + crossCheckBatchSize);
        const result = await api<OrganizeCrossCheckResult>("/organize/crosscheck", {
          method: "POST",
          body: JSON.stringify({ itemIds: batch })
        });
        errors.push(...result.errors);
        attempted += batch.length;
        checked += result.checked;
        for (const check of Object.values(result.results)) {
          tally[check.status === "agrees" ? "agrees" : check.status === "differs" ? "differs" : "other"] += 1;
        }
        setCrossCheckProgress({ done: attempted, total: pending.length });
        setPlan((current) => current && {
          ...current,
          items: current.items.map((item) => result.results[item.id] ? { ...item, crossCheck: result.results[item.id] } : item)
        });
      }
      setNotice(
        `${crossCheckStop.current ? "Cross-check stopped" : "Cross-check finished"}: ${checked.toLocaleString()} of ${pending.length.toLocaleString()} checked. ` +
        `Spotify agrees on ${tally.agrees.toLocaleString()}, differs on ${tally.differs.toLocaleString()}, ` +
        `could not find ${tally.other.toLocaleString()}.${tally.differs > 0 ? ' Use the "Spotify disagrees" filter to review them.' : ""}`
      );
    } catch (caught) {
      setNotice((caught as Error).message);
    } finally {
      setApplyErrors(errors);
      setCrossCheckProgress(null);
    }
  };

  const trashSelectedCandidates = async () => {
    if (selectedTrashSelections.length === 0) {
      return;
    }

    if (!window.confirm(`Move ${selectedTrashSelections.length} selected file(s) to the recycle bin?`)) {
      return;
    }

    setTrashBusyKey("bulk");
    previewRequestId.current += 1;
    setPreviewBusy(false);
    setNotice(null);
    setApplyErrors([]);

    try {
      const result = await api<OrganizeTrashResult>("/organize/trash/bulk", {
        method: "POST",
        body: JSON.stringify({ selections: selectedTrashSelections })
      });
      const errorSuffix = result.errors.length ? `, ${result.errors.length} errors` : "";
      setNotice(`${result.trashed} moved to recycle bin${errorSuffix}. Preview refreshed.`);
      setApplyErrors(result.errors);
      await load({ clearNotice: false, resetPlan: true });
    } catch (caught) {
      setNotice((caught as Error).message);
    } finally {
      setTrashBusyKey(null);
    }
  };

  return (
    <section className="panel">
      <div className="toolbar">
        <div className="organize-toolbar-copy">
          <strong>{plan ? `${filteredItems.length.toLocaleString()} ${organizePreviewFilters.find((item) => item.id === organizeFilter)?.label.toLowerCase()}` : previewBusy ? "Building preview" : "Organization preview"}</strong>
          <span>{plan ? `${plan.summary.ready} ready to apply · ${plan.summary.metadataReview} need identity review` : workflow?.message || "Review proposed changes before applying them."}</span>
        </div>
        <div className="button-row">
          <button className="secondary-button" type="button" onClick={() => load({ resetPlan: true })} disabled={previewBusy || applyBusy || Boolean(trashBusyKey)}>
            {previewBusy ? <Loader2 className="spin" size={18} /> : <RefreshCw size={18} />}
            <span>{previewBusy ? "Previewing" : "Preview"}</span>
          </button>
          {selectedTrashSelections.length > 0 && (
            <button className="danger-button" type="button" onClick={trashSelectedCandidates} disabled={previewBusy || applyBusy || Boolean(trashBusyKey)}>
              {trashBusyKey ? <Loader2 className="spin" size={18} /> : <Trash2 size={18} />}
              <span>{trashBusyKey ? "Moving" : `Trash ${selectedTrashSelections.length}`}</span>
            </button>
          )}
          {crossCheckProgress ? (
            <button className="secondary-button" type="button" onClick={() => { crossCheckStop.current = true; }}>
              <Loader2 className="spin" size={18} />
              <span>{`Checked ${crossCheckProgress.done}/${crossCheckProgress.total} · Stop`}</span>
            </button>
          ) : (
            uncheckedInView.length > 0 && (
              <button
                className="secondary-button"
                type="button"
                onClick={() => void crossCheck()}
                disabled={previewBusy || applyBusy || Boolean(trashBusyKey)}
                title="Look up each shown track on Spotify (by ISRC first) and flag any disagreement. Nothing is changed."
              >
                <ShieldCheck size={18} />
                <span>{`Cross-check ${uncheckedInView.length.toLocaleString()} with Spotify`}</span>
              </button>
            )
          )}
          <button
            className="primary-button"
            type="button"
            onClick={apply}
            disabled={previewBusy || applyBusy || Boolean(trashBusyKey) || Boolean(crossCheckProgress) || readyInView.length === 0}
            title={applyingSubset ? "Applies only the ready items that match the current filters" : "Applies every ready item"}
          >
            {applyBusy ? <Loader2 className="spin" size={18} /> : <Play size={18} />}
            <span>{applyBusy ? "Applying" : applyingSubset ? `Apply ${readyInView.length.toLocaleString()} shown` : `Apply all ${readyInView.length.toLocaleString()}`}</span>
          </button>
        </div>
      </div>
      {applyProgress && applyProgress.total > 0 ? (
        <DeterminateProgress
          label={`Applying organization plan: ${applyProgress.processed.toLocaleString()} of ${applyProgress.total.toLocaleString()} files`}
          value={(applyProgress.processed / applyProgress.total) * 100}
        />
      ) : (previewBusy || applyBusy || trashBusyKey) && (
        <ActionProgress
          label={trashBusyKey ? "Moving selected files to recycle bin" : applyBusy ? "Applying organization plan" : "Building organization preview"}
        />
      )}
      {notice && (
        <div className="notice-bar">
          {notice}
          {lastRunId && runs.find((run) => run.id === lastRunId && run.undoable > 0) && (
            <button
              className="secondary-button compact-button notice-undo"
              type="button"
              onClick={() => void undoRun(runs.find((run) => run.id === lastRunId)!)}
            >
              <Undo2 size={16} />
              <span>Undo this run</span>
            </button>
          )}
        </div>
      )}
      <OrganizeHistory runs={runs} disabled={previewBusy || applyBusy || Boolean(trashBusyKey)} onUndo={undoRun} />
      {plan?.warnings?.length ? (
        <details className="organizer-notes">
          <summary>{plan.warnings.length} index {pluralize("note", plan.warnings.length)}</summary>
          {plan.warnings.slice(0, 3).map((warning) => (
            <span key={warning}>{warning}</span>
          ))}
          {plan.warnings.length > 3 && <span>{plan.warnings.length - 3} more warnings</span>}
        </details>
      ) : null}
      {applyErrors.length > 0 && (
        <div className="error-list">
          {applyErrors.slice(0, 8).map((error) => (
            <span key={error}>{error}</span>
          ))}
          {applyErrors.length > 8 && <span>{applyErrors.length - 8} more errors</span>}
        </div>
      )}
      {!previewBusy && !plan && (
        <EmptyState
          icon={notice ? CircleAlert : FolderInput}
          title={notice ? "Preview failed" : organizePreviewEmptyTitle(workflow)}
          description={notice || organizePreviewEmptyDescription(workflow, workflowSummary)}
        />
      )}
      {plan && (
        <>
          <div className="organize-preview-tools">
            <div className="organize-filter-row">
              <div className="segmented-control organize-filter" role="radiogroup" aria-label="Preview status">
              {primaryOrganizeFilters.map((filter) => (
                <button
                  key={filter.id}
                  className={organizeFilter === filter.id ? "active" : ""}
                  type="button"
                  role="radio"
                  aria-checked={organizeFilter === filter.id}
                  onClick={() => {
                    setOrganizeFilter(filter.id);
                    setPageIndex(0);
                  }}
                >
                  <span>{filter.label}</span>
                  <strong>{filterCounts[filter.id].toLocaleString()}</strong>
                </button>
              ))}
              </div>
              {secondaryOrganizeFilters.length > 0 && (
                <label className="filter-select organize-more-filter" title={`${filterCounts.trackkeep} TrackKeep-protected tracks`}>
                  <SlidersHorizontal size={17} />
                  <select
                    aria-label="More preview filters"
                    value={secondaryFilterSelected ? organizeFilter : ""}
                    onChange={(event) => {
                      if (event.target.value) {
                        setOrganizeFilter(event.target.value as OrganizePreviewFilter);
                        setPageIndex(0);
                      }
                    }}
                  >
                    <option value="">More filters</option>
                    {secondaryOrganizeFilters.map((filter) => (
                      <option key={filter.id} value={filter.id}>{filter.label} ({filterCounts[filter.id].toLocaleString()})</option>
                    ))}
                  </select>
                </label>
              )}
            </div>
            {pageCount > 1 && <div className="pagination-controls" aria-label="Preview pages">
              <button
                className="icon-button"
                type="button"
                onClick={() => setPageIndex(0)}
                disabled={currentPage === 0}
                title="First page"
              >
                <ChevronsLeft size={18} />
              </button>
              <button
                className="icon-button"
                type="button"
                onClick={() => setPageIndex((current) => Math.max(0, current - 1))}
                disabled={currentPage === 0}
                title="Previous page"
              >
                <ChevronLeft size={18} />
              </button>
              <span>{pageRangeLabel}</span>
              <button
                className="icon-button"
                type="button"
                onClick={() => setPageIndex((current) => Math.min(pageCount - 1, current + 1))}
                disabled={currentPage >= pageCount - 1}
                title="Next page"
              >
                <ChevronRight size={18} />
              </button>
              <button
                className="icon-button"
                type="button"
                onClick={() => setPageIndex(pageCount - 1)}
                disabled={currentPage >= pageCount - 1}
                title="Last page"
              >
                <ChevronsRight size={18} />
              </button>
            </div>}
            <ChangeFilterBar
              counts={changeCounts}
              value={changeFilter}
              text={textFilter}
              onChange={(value) => {
                setChangeFilter(value);
                setPageIndex(0);
              }}
              onTextChange={(value) => {
                setTextFilter(value);
                setPageIndex(0);
              }}
            />
          </div>
          {filteredItems.length === 0 ? (
            <EmptyState
              icon={Check}
              title={organizeItems.length === 0 ? "No tracks to organize" : "No items in this filter"}
              description={
                organizeItems.length === 0
                  ? "Scan the library to load tracks before organizing."
                  : "Switch filters to see organized tracks, ready moves, or duplicate-target candidates."
              }
            />
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Status</th>
                    <th>Current → proposed</th>
                    <th>Resolve</th>
                  </tr>
                </thead>
                <tbody>
                  {pageItems.map((item) => (
                    <tr key={item.id}>
                      <td>
                        <StatusPill active={item.status === "ready"} label={organizeChangeLabel(item)} />
                        {item.changeKind && item.changeKind !== "none" && (
                          <span className={`change-kind change-kind-${item.changeKind}`}>{changeKindLabel(item.changeKind)}</span>
                        )}
                        {item.status !== "ready" && item.status !== "same" && (
                          <span className="status-detail">{item.message}</span>
                        )}
                        {item.status === "same" && isTrackKeepManaged(item.managedBy) && (
                          <span className="status-detail">{item.message}</span>
                        )}
                      </td>
                      <td className="organize-path-change">
                        <span className="path-label">Current</span>
                        <PathDiff value={item.sourceRelativePath} compareTo={item.targetRelativePath} />
                        {item.targetRelativePath ? (
                          <>
                            <span className="path-change-arrow" aria-hidden="true">↓</span>
                            <span className="path-label">Proposed</span>
                            <PathDiff value={item.targetRelativePath} compareTo={item.sourceRelativePath} />
                            {item.changes?.length || item.changeKind === "layout"
                              ? <ChangeDetails item={item} />
                              : <span className="status-detail">{organizeMetadataSourceLabel(item)}</span>}
                            <CrossCheckBadge check={item.crossCheck} />
                            {organizeNavidromeDiagnosticLabel(item) && (
                              <span className="status-detail navidrome-diagnostic">
                                {organizeNavidromeDiagnosticLabel(item)}
                              </span>
                            )}
                          </>
                        ) : (
                          item.message
                        )}
                      </td>
                      <td>
                        <div className="organize-resolve-actions">
                          {item.collision && (
                            <CollisionCandidates
                              item={item}
                              disabled={Boolean(trashBusyKey)}
                              selectedCandidateId={selectedTrashCandidates[item.id] || ""}
                              onSelect={(candidate) => {
                                setSelectedTrashCandidates((current) => {
                                  // "" records that the reviewer cleared the suggestion, so a refresh does not re-select it.
                                  return {
                                    ...current,
                                    [item.id]: candidate?.id ?? ""
                                  };
                                });
                              }}
                            />
                          )}
                          <SpotifyMetadataResolver
                            item={item}
                            disabled={previewBusy || applyBusy || Boolean(trashBusyKey)}
                            onResolved={(result) => {
                              showMutationPlan(result.plan);
                              setNotice(
                                `Spotify metadata selected for ${result.matchedTracks} ${pluralize("track", result.matchedTracks)} from ${result.selected.album}. Review the updated targets, then Apply.`
                              );
                            }}
                            onIdentified={(result) => {
                              showMutationPlan(result.plan);
                              setNotice("MusicBrainz identity confirmed. Review the updated target, then Apply.");
                            }}
                            onTrusted={(result) => {
                              showMutationPlan(result.plan);
                              setNotice(
                                `Trusted path metadata for ${result.trustedTracks} ${pluralize("track", result.trustedTracks)} in this folder. Review the updated targets, then Apply.`
                              );
                            }}
                            onSkipped={(result) => {
                              showMutationPlan(result.plan);
                              if (result.skipped) {
                                setOrganizeFilter("skipped");
                                setNotice("Track skipped. You can revisit it anytime from the Skipped section.");
                              } else {
                                setNotice("Track returned to organization review using the latest available metadata.");
                              }
                            }}
                          />
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </section>
  );
}
