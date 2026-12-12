const controller = new AbortController();

/** Aborted once NaviClean starts shutting down; long-running work checks it between files. */
export const shutdownSignal: AbortSignal = controller.signal;

export function isShuttingDown() {
  return controller.signal.aborted;
}

export function beginShutdown() {
  controller.abort();
}
