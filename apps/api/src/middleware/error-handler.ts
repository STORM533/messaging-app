import type { ErrorRequestHandler } from "express";
import { BackupUnavailable } from "../infrastructure/backup-control.js";

export const handleError: ErrorRequestHandler = (
  error: unknown,
  _request,
  response,
  next,
) => {
  if (response.headersSent) {
    next(new Error("HTTP response failed"));
    return;
  }
  if (error instanceof BackupUnavailable) {
    response.status(503).json({ status: "unavailable" });
    return;
  }
  const status =
    typeof error === "object" && error !== null && "status" in error
      ? error.status
      : undefined;
  if (status === 400 || status === 413 || status === 415) {
    response.status(status).json({ status: "invalid_request" });
    return;
  }
  response.status(500).json({ status: "error" });
};
