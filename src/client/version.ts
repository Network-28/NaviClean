export const appVersion = {
  version: "0.7.4",
  branch: import.meta.env?.VITE_APP_BRANCH || "unknown"
} as const;
