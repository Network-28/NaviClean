import os from "node:os";
import path from "node:path";
import { defineConfig } from "@playwright/test";

const port = 8181;
export const e2eRoot = process.env.NAVICLEAN_E2E_ROOT || path.join(os.tmpdir(), "naviclean-e2e");

export default defineConfig({
  testDir: "e2e",
  // The tests share one server and library, and each builds on the one before.
  workers: 1,
  fullyParallel: false,
  timeout: 60_000,
  reporter: process.env.CI ? [["list"], ["github"]] : "list",
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    trace: "off",
    launchOptions: process.env.PLAYWRIGHT_CHROMIUM_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH } : {}
  },
  webServer: {
    command: "node e2e/fixture-server.mjs",
    url: `http://127.0.0.1:${port}/`,
    reuseExistingServer: false,
    timeout: 60_000,
    env: {
      NODE_ENV: "production",
      PORT: String(port),
      NAVICLEAN_E2E_ROOT: e2eRoot,
      NAVICLEAN_DATA_DIR: path.join(e2eRoot, "data"),
      NAVICLEAN_MUSIC_DIR: path.join(e2eRoot, "music"),
      NAVICLEAN_SECURE_COOKIES: "false"
    }
  }
});
