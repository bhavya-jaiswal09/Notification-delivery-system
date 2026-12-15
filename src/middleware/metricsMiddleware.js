import { httpRequestDurationMs } from "../config/metrics.js";

/**
 * Records every HTTP request's duration as a Prometheus histogram, labeled by a normalized
 * route (never the raw URL - a raw `/internal/dlq/4217` would create one time series PER id,
 * unbounded cardinality growth). `req.baseUrl + req.route.path` is Express's own normalized
 * form ("/internal/dlq/:id"), available once routing has resolved - read in the `finish`
 * handler (after the response is sent), not before, since `req.route` is unset until a route
 * actually matches. A request that never matches any route (404) falls back to `req.path`
 * capped/labeled as "unmatched" - still bounded cardinality, still useful for spotting a scan/
 * probe pattern without ever emitting one series per garbage path.
 */
export function metricsMiddleware(req, res, next) {
  const start = process.hrtime.bigint();
  res.on("finish", () => {
    const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
    const route = req.route ? `${req.baseUrl}${req.route.path}` : "unmatched";
    httpRequestDurationMs.observe({ method: req.method, route, status_code: res.statusCode }, durationMs);
  });
  next();
}
