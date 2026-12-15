import { Router } from "express";
import { authenticateStaticToken } from "../../middleware/authenticateStaticToken.js";
import { trustedScope } from "../../middleware/trustedScope.js";
import { ok, fail } from "../../utils/respond.js";
import { listSubscriptionsForAdmin, getScheduleHistory, getSubscriptionByIdForAdmin } from "./digests.repository.js";

export const digestsAdminRouter = Router();

// Deliberately NOT requireTenantScope, same reasoning as analytics/dlq/deliveries/policies: a
// Super Admin Digest Administration view needs a genuine platform-wide tier. This is a
// SEPARATE router from digestSubscriptionsRouter (mounted at a different path, see app.js) -
// the end-user-facing "my subscriptions" contract (requires X-User-Id) is completely
// untouched; this one instead browses across every user in scope, which that contract can't
// do (and shouldn't - a real user has no business seeing another user's subscriptions).
digestsAdminRouter.use(authenticateStaticToken, trustedScope);

digestsAdminRouter.get("/", async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 25, 100);
    const items = await listSubscriptionsForAdmin({
      tenantId: req.context.tenantId || undefined,
      organizationId: req.context.organizationId || undefined,
      softwareId: req.context.softwareId || undefined,
      enabled: req.query.enabled === undefined ? undefined : req.query.enabled === "true",
      frequency: req.query.frequency || undefined,
      timezone: req.query.timezone || undefined,
      channel: req.query.channel || undefined,
      cursor: req.query.cursor ? Number(req.query.cursor) : undefined,
      limit
    });
    return ok(res, items);
  } catch (error) {
    next(error);
  }
});

digestsAdminRouter.get("/:id/history", async (req, res, next) => {
  try {
    // Confirms the subscription is actually in scope before showing its history - same
    // "never leak existence across scope, always 404" rule as the DLQ/delivery trace endpoints.
    const scope = {
      tenantId: req.context.tenantId || undefined,
      organizationId: req.context.organizationId || undefined,
      softwareId: req.context.softwareId || undefined
    };
    const subscription = await getSubscriptionByIdForAdmin(req.params.id, scope);
    if (!subscription) return fail(res, 404, "Digest subscription not found");

    const history = await getScheduleHistory(req.params.id, scope);
    return ok(res, history);
  } catch (error) {
    next(error);
  }
});
