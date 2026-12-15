import { ArrowUpFromLine, RefreshCw, Settings, Share2 } from "lucide-react";
import { useEffect, useState } from "react";
import type { SoulseekUpload, SoulseekUploadsView } from "../../shared/types";
import { api } from "../api";
import { ActionProgress, EmptyState } from "../components/common";
import { Badge, Section, Spinner } from "../components/ui";
import { formatBytes, formatRelative } from "../lib/format";
import { routeHref } from "../lib/router";
import { soulseekStateLabel, soulseekStateTone } from "../lib/soulseek";

const refreshMs = 5_000;

/** What other Soulseek users are downloading from this library, the way a Soulseek client's Uploads tab shows it. */
export function SharingPage() {
  const [view, setView] = useState<SoulseekUploadsView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      setView(await api<SoulseekUploadsView>("/soulseek/uploads"));
      setError(null);
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), refreshMs);
    return () => window.clearInterval(timer);
  }, []);

  if (!view) {
    return error ? <div className="error-list"><span>{error}</span></div> : <ActionProgress label="Loading uploads" />;
  }

  const { status, uploads, totals } = view;
  return (
    <div className="page-stack">
      {error && <div className="error-list"><span>{error}</span></div>}

      <Section
        title="Soulseek sharing"
        description={status.message}
        actions={
          <>
            <Badge tone={soulseekStateTone(status.state)}>{soulseekStateLabel(status.state)}</Badge>
            <button className="icon-button" type="button" title="Refresh" disabled={loading} onClick={() => void load()}>
              {loading ? <Spinner /> : <RefreshCw size={16} />}
            </button>
          </>
        }
      >
        {status.enabled ? (
          <div className="sharing-summary">
            <Stat label="Sending now" value={String(totals.active)} />
            <Stat label="Waiting in your queue" value={String(totals.queued)} />
            <Stat label="Finished" value={String(totals.completed)} />
            <Stat label="Failed or cancelled" value={String(totals.failed)} />
            <Stat label="Sent" value={formatBytes(totals.bytesSent)} />
            <Stat label="Users" value={String(totals.peers)} />
            <Stat
              label="Shared files"
              value={status.scanningShares ? "Scanning" : status.sharedFiles === null ? "…" : status.sharedFiles.toLocaleString()}
            />
          </div>
        ) : (
          <EmptyState
            icon={Share2}
            title="Soulseek is off"
            description="Nothing is shared. Turning Soulseek on adds it as a download source and shares your library with other Soulseek users."
          />
        )}
        {!status.enabled && (
          <a className="secondary-button fit" href={routeHref("settings", { section: "downloads" })}>
            <Settings size={16} />
            <span>Soulseek settings</span>
          </a>
        )}
      </Section>

      {status.enabled && (
        <Section title="Uploads" description="Kept for 7 days. Other users see your library as a folder called Music, never its real location.">
          {uploads.length === 0 ? (
            <EmptyState icon={ArrowUpFromLine} title="No uploads yet" description="When someone downloads from your library it shows up here." />
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>User</th>
                    <th>File</th>
                    <th>Progress</th>
                    <th>Speed</th>
                    <th>Status</th>
                    <th>Requested</th>
                  </tr>
                </thead>
                <tbody>
                  {uploads.map((upload) => (
                    <UploadRow key={upload.id} upload={upload} />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Section>
      )}
    </div>
  );
}

function UploadRow({ upload }: { upload: SoulseekUpload }) {
  const parts = upload.filename.split(/[\\/]/).filter(Boolean);
  const name = parts.at(-1) ?? upload.filename;
  const folder = parts.slice(0, -1).join(" / ");
  return (
    <tr>
      <td>{upload.username}</td>
      <td>
        <strong>{name}</strong>
        {folder && <span className="muted block">{folder}</span>}
      </td>
      <td>
        <progress max={100} value={upload.percentComplete} /> {Math.round(upload.percentComplete)}%
        <span className="muted block">
          {formatBytes(upload.bytesTransferred)} of {formatBytes(upload.size)}
        </span>
      </td>
      <td>{upload.averageSpeed > 0 ? `${formatBytes(upload.averageSpeed)}/s` : "—"}</td>
      <td>
        <Badge tone={uploadTone(upload.state)}>{uploadStateLabel(upload)}</Badge>
      </td>
      <td>{formatRelative(upload.requestedAt)}</td>
    </tr>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="sharing-stat">
      <span className="muted">{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

export function uploadStateLabel(upload: Pick<SoulseekUpload, "state" | "placeInQueue">) {
  const state = upload.state;
  if (/Succeeded/i.test(state)) return "Sent";
  if (/Cancelled/i.test(state)) return "Cancelled";
  if (/Rejected/i.test(state)) return "Rejected";
  if (/TimedOut/i.test(state)) return "Timed out";
  if (/Completed/i.test(state)) return "Failed";
  if (/InProgress/i.test(state)) return "Sending";
  if (/Initializing/i.test(state)) return "Starting";
  if (/Queued/i.test(state)) return upload.placeInQueue ? `Queued (#${upload.placeInQueue})` : "Queued";
  return state || "Unknown";
}

function uploadTone(state: string) {
  if (/Succeeded/i.test(state)) return "success" as const;
  if (/Completed/i.test(state)) return "danger" as const;
  if (/InProgress|Initializing/i.test(state)) return "info" as const;
  return "neutral" as const;
}
