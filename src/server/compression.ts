import compression from "compression";
import type { Request, Response } from "express";

/**
 * Gzips responses over 1 KB. The Organize plan for a large library is tens of megabytes of
 * repetitive JSON and shrinks about twentyfold; level 4 keeps most of that saving at about
 * half the CPU of the default level. Event streams are never compressed, because buffering
 * would hold back live updates.
 */
export const compressResponses = compression({
  level: 4,
  threshold: 1024,
  filter: (req: Request, res: Response) => {
    if (String(req.headers.accept || "").includes("text/event-stream")) {
      return false;
    }
    if (String(res.getHeader("Content-Type") || "").startsWith("text/event-stream")) {
      return false;
    }
    return compression.filter(req, res);
  }
});
