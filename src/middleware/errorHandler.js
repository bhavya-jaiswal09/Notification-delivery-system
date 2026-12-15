import { logger } from "../config/logger.js";
import { ApiError } from "../utils/apiError.js";

export function notFound(req, res) {
  res.status(404).json({ success: false, message: "Route not found" });
}

export function errorHandler(err, req, res, next) { // eslint-disable-line no-unused-vars
  if (err instanceof ApiError) {
    return res.status(err.statusCode).json({
      success: false,
      message: err.message,
      code: err.code
    });
  }

  // express.json()'s body-parser (via the `bytes`/`raw-body` libs) throws a plain Error with
  // status 413 and type "entity.too.large" for an oversized payload - not an ApiError, but a
  // client error, not a server fault. Never log the rejected body (raw-body aborts before
  // buffering the full oversized payload, so there is nothing to accidentally log here anyway).
  if (err.status === 413 || err.type === "entity.too.large") {
    logger.warn({ requestId: req.requestId, path: req.path }, "Request body exceeded max size");
    return res.status(413).json({
      success: false,
      message: "Request body too large",
      code: "PAYLOAD_TOO_LARGE"
    });
  }

  logger.error({ err, requestId: req.requestId, path: req.path }, "Unhandled error");
  res.status(500).json({ success: false, message: "Internal server error" });
}
