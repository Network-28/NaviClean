import type { Server } from "node:http";
import { stopBackups } from "./backup.js";
import { closeDb } from "./db.js";
import { stopBackgroundWork } from "./engine/background.js";
import { drainLibraryLock } from "./library-lock.js";
import { cancelScan, stopAutoScan } from "./scan-service.js";
import { stopSoulseek } from "./soulseek/daemon.js";
import { beginShutdown, isShuttingDown } from "./shutdown-signal.js";

/** How long to wait for the current file operation before exiting anyway. */
const defaultDrainTimeoutMs = 25_000;

export type ShutdownOptions = {
  drainTimeoutMs?: number;
  exit?: (code: number) => void;
  log?: (message: string) => void;
};

/**
 * Stops NaviClean without leaving a library write half done: new requests and library tasks are
 * refused, a running scan is cancelled, an Organize apply stops after its current file, and the
 * process exits once every queued library task has finished (or the timeout passes).
 */
export async function shutdown(server: Server | null, reason: string, options: ShutdownOptions = {}) {
  if (isShuttingDown()) {
    return;
  }
  const log = options.log ?? ((message: string) => console.log(message));
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const drainTimeoutMs = options.drainTimeoutMs ?? drainTimeoutFromEnv();

  log(`${reason}: finishing the current library change before stopping.`);
  beginShutdown();
  stopAutoScan();
  stopBackups();
  stopBackgroundWork();
  cancelScan();
  server?.close();
  // Event streams never end on their own; idle keep-alive sockets would also hold close() open.
  server?.closeIdleConnections();
  server?.closeAllConnections();

  // The Soulseek client stops alongside the library drain, not after it.
  const soulseekStopped = stopSoulseek().catch((error) => log(`Could not stop the Soulseek client cleanly: ${(error as Error).message}`));
  let timer: NodeJS.Timeout | undefined;
  const drained = await Promise.race([
    drainLibraryLock().then(() => true),
    new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), drainTimeoutMs);
    })
  ]);
  clearTimeout(timer);
  await soulseekStopped;

  if (!drained) {
    log(`A library change was still running after ${Math.round(drainTimeoutMs / 1000)} s; stopping anyway.`);
  }

  try {
    closeDb();
  } catch (error) {
    log(`Could not close the database cleanly: ${(error as Error).message}`);
  }
  log("NaviClean stopped.");
  exit(drained ? 0 : 1);
}

export function installShutdownHandlers(server: Server) {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      void shutdown(server, `Received ${signal}`);
    });
  }
}

function drainTimeoutFromEnv() {
  const seconds = Number.parseInt(process.env.NAVICLEAN_SHUTDOWN_TIMEOUT || "", 10);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : defaultDrainTimeoutMs;
}
