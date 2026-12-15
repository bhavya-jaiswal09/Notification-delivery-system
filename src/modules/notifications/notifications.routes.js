import { Router } from "express";
import { authenticateStaticToken } from "../../middleware/authenticateStaticToken.js";
import { trustedScope, requireTenantScope } from "../../middleware/trustedScope.js";
import { ok, fail } from "../../utils/respond.js";
import {
  listInAppNotifications,
  getUnreadCount,
  getInAppNotificationById,
  markRead,
  markAllRead,
  dismiss
} from "./notifications.repository.js";

export const notificationsRouter = Router();

notificationsRouter.use(authenticateStaticToken, trustedScope, requireTenantScope);

function requireUser(req, res) {
  if (!req.context.userId) {
    fail(res, 400, "X-User-Id is required for feed operations");
    return false;
  }
  return true;
}

// List and unread-count are the only two feed operations a tenant (company-owner) session
// can reach without a userId - trustedScope already guarantees organizationId is present
// (requireTenantScope, above), so req.context.userId === null here means "give me the
// organization-wide aggregate feed" rather than one person's feed. Every other endpoint
// below (single item, mark read, mark all read, dismiss) still requires a real userId -
// those are inherently per-person actions, aggregating them has no sensible meaning.
notificationsRouter.get("/", async (req, res, next) => {
  try {
    const filter = ["ALL", "UNREAD", "READ"].includes(req.query.filter) ? req.query.filter : "ALL";
    const limit = Math.min(Number(req.query.limit) || 20, 100);
    const cursor = req.query.cursor ? Number(req.query.cursor) : null;

    const items = await listInAppNotifications({
      tenantId: req.context.tenantId,
      organizationId: req.context.organizationId,
      softwareId: req.context.softwareId,
      userId: req.context.userId,
      filter,
      category: req.query.category || null,
      cursor,
      limit
    });

    const nextCursor = items.length === limit ? items[items.length - 1].id : null;
    return ok(res, { items, nextCursor });
  } catch (error) {
    next(error);
  }
});

notificationsRouter.get("/unread-count", async (req, res, next) => {
  try {
    const count = await getUnreadCount({
      tenantId: req.context.tenantId,
      organizationId: req.context.organizationId,
      softwareId: req.context.softwareId,
      userId: req.context.userId
    });
    return ok(res, { count });
  } catch (error) {
    next(error);
  }
});

notificationsRouter.get("/:id", async (req, res, next) => {
  try {
    if (!requireUser(req, res)) return;
    const item = await getInAppNotificationById({
      tenantId: req.context.tenantId,
      organizationId: req.context.organizationId,
      softwareId: req.context.softwareId,
      userId: req.context.userId,
      id: req.params.id
    });
    if (!item) return fail(res, 404, "Notification not found");
    return ok(res, item);
  } catch (error) {
    next(error);
  }
});

notificationsRouter.patch("/:id/read", async (req, res, next) => {
  try {
    if (!requireUser(req, res)) return;
    const item = await markRead({
      tenantId: req.context.tenantId,
      organizationId: req.context.organizationId,
      softwareId: req.context.softwareId,
      userId: req.context.userId,
      id: req.params.id
    });
    if (!item) return fail(res, 404, "Notification not found");
    return ok(res, item);
  } catch (error) {
    next(error);
  }
});

notificationsRouter.post("/read-all", async (req, res, next) => {
  try {
    if (!requireUser(req, res)) return;
    const updated = await markAllRead({
      tenantId: req.context.tenantId,
      organizationId: req.context.organizationId,
      softwareId: req.context.softwareId,
      userId: req.context.userId
    });
    return ok(res, { updated });
  } catch (error) {
    next(error);
  }
});

notificationsRouter.patch("/:id/dismiss", async (req, res, next) => {
  try {
    if (!requireUser(req, res)) return;
    const item = await dismiss({
      tenantId: req.context.tenantId,
      organizationId: req.context.organizationId,
      softwareId: req.context.softwareId,
      userId: req.context.userId,
      id: req.params.id
    });
    if (!item) return fail(res, 404, "Notification not found");
    return ok(res, item);
  } catch (error) {
    next(error);
  }
});
