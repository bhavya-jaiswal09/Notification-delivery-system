import { randomUUID } from "crypto";

export function requestId(req, res, next) {
  const incoming = req.get("X-Request-Id");
  req.requestId = incoming && incoming.trim() ? incoming.trim() : randomUUID();
  res.setHeader("X-Request-Id", req.requestId);
  next();
}
