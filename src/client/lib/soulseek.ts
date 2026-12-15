import type { SoulseekState } from "../../shared/types";

export function soulseekStateLabel(state: SoulseekState) {
  switch (state) {
    case "connected":
      return "Connected";
    case "connecting":
      return "Connecting";
    case "starting":
      return "Starting";
    case "error":
      return "Problem";
    case "unavailable":
      return "Not installed";
    default:
      return "Off";
  }
}

export function soulseekStateTone(state: SoulseekState) {
  switch (state) {
    case "connected":
      return "success" as const;
    case "connecting":
    case "starting":
      return "info" as const;
    case "error":
      return "danger" as const;
    case "unavailable":
      return "warning" as const;
    default:
      return "neutral" as const;
  }
}
