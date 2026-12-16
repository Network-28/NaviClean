export const appVersion = {
  version: "1.0.0",
  branch: import.meta.env?.VITE_APP_BRANCH || "unknown"
} as const;
