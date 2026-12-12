let lockTail: Promise<unknown> = Promise.resolve();
let closed = false;

/** Thrown when a library task is queued after shutdown has started. */
export class LibraryLockClosedError extends Error {
  constructor() {
    super("NaviClean is shutting down. Nothing was changed; try again once it restarts.");
  }
}

/**
 * Runs `task` after every previously queued library task has settled.
 *
 * Everything that reads the catalog (or decision stores) and writes a changed version back goes
 * through this lock, so two writers can never interleave a load/modify/save and lose each other's
 * changes. The lock is not re-entrant: a task must not call withLibraryLock again.
 */
export function withLibraryLock<T>(task: () => Promise<T>): Promise<T> {
  if (closed) {
    return Promise.reject(new LibraryLockClosedError());
  }
  const result = lockTail.catch(() => undefined).then(task);
  lockTail = result.catch(() => undefined);
  return result;
}

/**
 * Refuses new library tasks and resolves once every task already queued has settled, so a
 * shutdown never stops the process in the middle of a retag, move or catalog write.
 */
export function drainLibraryLock(): Promise<void> {
  closed = true;
  return lockTail.then(() => undefined);
}

/** Test helper: accepts library tasks again after a drain. */
export function reopenLibraryLockForTests() {
  closed = false;
}
