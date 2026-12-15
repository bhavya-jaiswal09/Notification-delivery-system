import { Router } from "express";
import { authenticateStaticToken } from "../../middleware/authenticateStaticToken.js";
import { ok } from "../../utils/respond.js";
import { getRetentionPolicy, getLastRetentionRun, previewRetentionCleanup, forceRunRetentionCleanup } from "./retention.service.js";

/**
 * Admin-only, platform-wide (retention is a platform-level operational policy, not something
 * scoped per tenant/org - same reasoning as queue-health/analytics' own "no requireTenantScope"
 * design). No trustedScope/tenant context is meaningful here at all, so this router uses only
 * authenticateStaticToken, not the full trustedScope chain the other admin routers use.
 */
export const retentionRouter = Router();

retentionRouter.use(authenticateStaticToken);

retentionRouter.get("/status", async (req, res, next) => {
  try {
    const [preview, lastRun] = await Promise.all([previewRetentionCleanup(), Promise.resolve(getLastRetentionRun())]);
    return ok(res, {
      policy: getRetentionPolicy(),
      pending_deletion_counts: preview,
      last_run: lastRun
    });
  } catch (error) {
    next(error);
  }
});

/** Forces an immediate run, outside the normal RETENTION_INTERVAL_HOURS cadence - for an operator who doesn't want to wait, or wants to verify a policy change took effect. Updates the same "last run" state maybeRunRetentionCleanup's own scheduled tick tracks, so a manual run also resets the next scheduled one's clock (deliberate - avoids running twice in quick succession). */
retentionRouter.post("/run", async (req, res, next) => {
  try {
    const result = await forceRunRetentionCleanup();
    return ok(res, result, "Retention cleanup run complete");
  } catch (error) {
    next(error);
  }
});
