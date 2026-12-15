import crypto from "crypto";
import { env } from "../config/env.js";
import { ApiError } from "../utils/apiError.js";

function tokensMatch(provided, expected) {
  const providedBuf = Buffer.from(provided);
  const expectedBuf = Buffer.from(expected);
  if (providedBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

export function authenticateStaticToken(req, res, next) {
  const header = req.headers.authorization || "";
  const [scheme, token] = header.split(" ");

  // Never let the raw Authorization header reach logs/downstream code.
  delete req.headers.authorization;

  if (scheme !== "Bearer" || !token || !tokensMatch(token, env.serviceToken)) {
    return next(new ApiError(401, "UNAUTHORIZED", "Missing or invalid static token"));
  }
  next();
}
