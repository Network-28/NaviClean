import type { LibraryStats, OrganizePlan, OrganizeTrashSelection, TrackFile } from "../../../shared/types";
import { isTrackKeepManaged, navidromeMatchMethodLabel, pathDirectory, pathFilename } from "../../lib/format";
import { changeKindLabel, organizeChangeFilters, type OrganizeChangeFilter } from "../organize-review";


/** Names an apply after the filters that selected it, so the history says what each run was. */
export function applyRunLabel(changeFilter: OrganizeChangeFilter, textFilter: string, count: number) {
  const parts = [
    changeFilter === "all" ? "" : organizeChangeFilters.find((filter) => filter.id === changeFilter)?.label ?? "",
    textFilter.trim() ? `“${textFilter.trim()}”` : ""
  ].filter(Boolean);
  return `${parts.length ? parts.join(" · ") : "All ready moves"} · ${count.toLocaleString()} ${count === 1 ? "file" : "files"}`;
}

/** "Year: 212, Formatting only: 40", shown in the apply confirmation. */
export function summarizeChangeKinds(items: Array<OrganizePlan["items"][number]>) {
  const counts = new Map<string, number>();
  for (const item of items) {
    const label = changeKindLabel(item.changeKind) || "Other";
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return Array.from(counts, ([label, count]) => `${label}: ${count.toLocaleString()}`).join(", ");
}

export type OrganizePreviewFilter = "attention" | "metadata-review" | "navidrome-unmatched" | "skipped" | "ready" | "duplicate-target" | "conflict" | "missing" | "trackkeep" | "same" | "all";
export type OrganizePreviewItem = OrganizePlan["items"][number];
export type SpotifyResolvableItem = Pick<
  TrackFile,
  "id" | "albumArtist" | "album" | "artist" | "title" | "managedBy" | "organizeSkippedAt" | "metadataConfidence" | "metadataSuggestion" | "identification"
>;

export const organizePreviewPageSize = 150;
export const organizePreviewFilters: Array<{ id: OrganizePreviewFilter; label: string }> = [
  { id: "attention", label: "Needs action" },
  { id: "metadata-review", label: "Identity review" },
  { id: "navidrome-unmatched", label: "Navidrome unmatched" },
  { id: "skipped", label: "Skipped" },
  { id: "ready", label: "Ready" },
  { id: "duplicate-target", label: "Duplicates" },
  { id: "conflict", label: "Conflicts" },
  { id: "missing", label: "Missing" },
  { id: "trackkeep", label: "TrackKeep" },
  { id: "same", label: "Organized" },
  { id: "all", label: "All" }
];


export function organizePreviewEmptyTitle(workflow?: LibraryStats["workflow"]) {
  if (!workflow) {
    return "Run organization preview";
  }

  if (workflow.stage === "organize") {
    return "Preview needed to review organization";
  }

  if (workflow.duplicateScanReady) {
    return "Organization clear";
  }

  return workflow.scanned ? "Scan status changed" : "Scan library first";
}

export function organizePreviewEmptyDescription(workflow?: LibraryStats["workflow"], blockerSummary = "") {
  if (!workflow) {
    return "Preview checks the library for moves, conflicts, and missing files before duplicate cleanup.";
  }

  if (workflow.stage === "organize") {
    return blockerSummary
      ? `NaviClean found ${blockerSummary}. Generate the preview to review and apply the organization plan.`
      : "Generate the preview to review the current organization plan.";
  }

  if (workflow.duplicateScanReady) {
    return "There are no pending moves, conflicts, or missing files. You can check duplicate cleanup.";
  }

  return workflow.scanned
    ? "Refresh after the current scan settles, then generate an organization preview."
    : "Scan the library before generating an organization preview.";
}

export function workflowBlockerSummary(workflow?: LibraryStats["workflow"]) {
  if (!workflow || workflow.stage !== "organize") {
    return "";
  }

  return [
    countWorkflowItem(workflow.pendingMoves, "move"),
    countWorkflowItem(workflow.organizationConflicts, "conflict"),
    countWorkflowItem(workflow.metadataReview, "identity review"),
    countWorkflowItem(workflow.missingFiles, "missing file")
  ].filter(Boolean).join(", ");
}

export function countWorkflowItem(count: number, noun: string) {
  if (count <= 0) {
    return "";
  }

  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

export function organizeMetadataSourceLabel(item: OrganizePreviewItem) {
  if (item.identification?.status === "trackkeep-confirmed") {
    return "TrackKeep identity";
  }

  if (item.identification?.status === "musicbrainz-tagged") {
    return "MusicBrainz IDs from the file's tags";
  }

  if (item.identification?.source === "musicbrainz") {
    if (item.identification.status === "user-confirmed") {
      return "User-confirmed MusicBrainz metadata";
    }
    return item.identification.candidateSource === "musicbrainz-search"
      ? "MusicBrainz search candidate"
      : "AcoustID / MusicBrainz candidate";
  }

  if (item.metadataConfidence === "path-suggestion") {
    return "Path suggestion — confirmation required";
  }

  if (item.targetSource === "navidrome") {
    return item.navidromeEnrichment?.matchMethod
      ? `Navidrome metadata (${navidromeMatchMethodLabel(item.navidromeEnrichment.matchMethod)})`
      : "Navidrome metadata";
  }

  if (item.targetSource === "spotify") {
    return "Spotify metadata";
  }

  if (item.targetSource === "musicbrainz") {
    return "MusicBrainz metadata";
  }

  if (item.status === "same" && item.sourceRelativePath === item.targetRelativePath) {
    return "Path-organized/local metadata";
  }

  return "Local metadata";
}

export function organizeNavidromeDiagnosticLabel(item: OrganizePreviewItem) {
  const diagnostic = item.navidromeEnrichment;

  if (!diagnostic || diagnostic.code === "matched") {
    return "";
  }

  return diagnostic.message;
}

export function countOrganizePreviewFilters(items: OrganizePreviewItem[]) {
  const counts: Record<OrganizePreviewFilter, number> = {
    attention: 0,
    "metadata-review": 0,
    "navidrome-unmatched": 0,
    skipped: 0,
    ready: 0,
    "duplicate-target": 0,
    conflict: 0,
    missing: 0,
    trackkeep: 0,
    same: 0,
    all: 0
  };

  for (const item of items) {
    counts.all += 1;

    if (item.navidromeEnrichment?.status === "unmatched") {
      counts["navidrome-unmatched"] += 1;
    }

    if (isTrackKeepManaged(item.managedBy)) {
      counts.trackkeep += 1;
    }

    if (item.organizeSkippedAt) {
      counts.skipped += 1;
    }

    if (item.status === "same") {
      counts.same += 1;
    } else if (item.status === "metadata-review") {
      counts["metadata-review"] += 1;
      counts.attention += 1;
    } else if (item.status === "duplicate-target") {
      counts["duplicate-target"] += 1;
    } else if (item.status !== "skipped") {
      counts.attention += 1;
    }

    if (item.status === "ready") {
      counts.ready += 1;
    }

    if (item.status === "conflict" || item.status === "outside-library") {
      counts.conflict += 1;
    }

    if (item.status === "missing-source") {
      counts.missing += 1;
    }
  }

  return counts;
}

export function organizePreviewItemMatchesFilter(item: OrganizePreviewItem, filter: OrganizePreviewFilter) {
  if (filter === "all") {
    return true;
  }

  if (filter === "attention") {
    return item.status !== "same" && item.status !== "skipped" && item.status !== "duplicate-target";
  }

  if (filter === "conflict") {
    return item.status === "conflict" || item.status === "outside-library";
  }

  if (filter === "metadata-review") {
    return item.status === "metadata-review";
  }

  if (filter === "navidrome-unmatched") {
    return item.navidromeEnrichment?.status === "unmatched";
  }

  if (filter === "skipped") {
    return Boolean(item.organizeSkippedAt);
  }

  if (filter === "missing") {
    return item.status === "missing-source";
  }

  if (filter === "trackkeep") {
    return isTrackKeepManaged(item.managedBy);
  }

  return item.status === filter;
}

export function selectOrganizeFilterAfterRefresh(current: OrganizePreviewFilter, plan: OrganizePlan) {
  const counts = countOrganizePreviewFilters(plan.items);

  if (counts[current] > 0) {
    return current;
  }

  if (counts.attention > 0) {
    return "attention";
  }

  return "all";
}

/**
 * The candidate a confirmed identity came from. Confirming keeps the candidate list so the release
 * can still be changed, so the list has to show which one is already in effect.
 */
export function selectedOrganizeTrashSelections(
  items: OrganizePreviewItem[],
  selectedCandidates: Record<string, string>
): OrganizeTrashSelection[] {
  return Object.entries(selectedCandidates)
    .filter(([itemId, candidateId]) => itemHasCollisionCandidate(items, itemId, candidateId))
    .map(([itemId, candidateId]) => ({ itemId, candidateId }));
}

export function pruneSelectedTrashCandidates(items: OrganizePreviewItem[], selectedCandidates: Record<string, string>) {
  return Object.fromEntries(
    Object.entries(selectedCandidates).filter(([itemId, candidateId]) =>
      candidateId
        ? itemHasCollisionCandidate(items, itemId, candidateId)
        : items.some((item) => item.id === itemId && item.collision)
    )
  );
}

export function itemHasCollisionCandidate(items: OrganizePreviewItem[], itemId: string, candidateId: string) {
  return Boolean(
    items.find((item) =>
      item.id === itemId && item.collision?.candidates.some((candidate) => candidate.id === candidateId)
    )
  );
}

export function organizeChangeLabel(item: OrganizePlan["items"][number]) {
  if (item.status === "same") {
    if (isTrackKeepManaged(item.managedBy)) {
      return "TrackKeep";
    }

    return "Already organized";
  }

  if (item.status === "conflict") {
    return "Conflict";
  }

  if (item.status === "metadata-review") {
    return "Identity review";
  }

  if (item.status === "skipped") {
    return "Skipped";
  }

  if (item.status === "duplicate-target") {
    return "Duplicate target";
  }

  if (item.status === "outside-library") {
    return "Blocked";
  }

  if (item.status === "missing-source") {
    return "Missing source";
  }

  if (item.sourceRelativePath === item.targetRelativePath) {
    return "Ready";
  }

  const sourceDir = pathDirectory(item.sourceRelativePath);
  const targetDir = pathDirectory(item.targetRelativePath);
  const sourceName = pathFilename(item.sourceRelativePath);
  const targetName = pathFilename(item.targetRelativePath);

  if (sourceDir === targetDir && sourceName !== targetName) {
    return "Rename file";
  }

  if (sourceDir !== targetDir && sourceName === targetName) {
    return "Move folder";
  }

  return "Move + rename";
}

