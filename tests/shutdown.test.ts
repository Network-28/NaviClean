import assert from "node:assert/strict";
import { test } from "node:test";
import { drainLibraryLock, LibraryLockClosedError, reopenLibraryLockForTests, withLibraryLock } from "../src/server/library-lock.js";

test("draining the library lock waits for queued tasks and refuses new ones", async () => {
  const order: string[] = [];
  let release!: () => void;
  const first = withLibraryLock(async () => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    order.push("first");
  });
  const second = withLibraryLock(async () => {
    order.push("second");
  });

  let drained = false;
  const drain = drainLibraryLock().then(() => {
    drained = true;
  });
  await assert.rejects(withLibraryLock(async () => order.push("late")), LibraryLockClosedError);

  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(drained, false, "the drain must wait for the running task");

  release();
  await Promise.all([first, second, drain]);
  assert.deepEqual(order, ["first", "second"]);
  reopenLibraryLockForTests();
});
