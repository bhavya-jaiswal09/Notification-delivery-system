import express from "express";
import helmet from "helmet";
import pinoHttp from "pino-http";
import { logger } from "./config/logger.js";
import { env } from "./config/env.js";
import { requestId } from "./middleware/requestId.js";
import { metricsMiddleware } from "./middleware/metricsMiddleware.js";
import { notFound, errorHandler } from "./middleware/errorHandler.js";
import { healthRouter } from "./modules/health.routes.js";
import { metricsRouter } from "./modules/observability/metrics.routes.js";
import { eventsRouter } from "./modules/events/events.routes.js";
import { notificationsRouter } from "./modules/notifications/notifications.routes.js";
import { devicesRouter } from "./modules/devices/devices.routes.js";
import { presenceRouter } from "./modules/presence/presence.routes.js";
import { preferencesRouter } from "./modules/preferences/preferences.routes.js";
import { templatesRouter } from "./modules/templates/templates.routes.js";
import { dlqRouter } from "./modules/dlq/dlq.routes.js";
import { deliveriesRouter } from "./modules/deliveries/deliveries.routes.js";
import { analyticsRouter, queueHealthRouter } from "./modules/analytics/analytics.routes.js";
import { policiesRouter } from "./modules/policies/policies.routes.js";
import { digestSubscriptionsRouter } from "./modules/digests/digests.routes.js";
import { digestsAdminRouter } from "./modules/digests/digestsAdmin.routes.js";
import { webhookEndpointsRouter } from "./modules/webhooks/webhookEndpoints.routes.js";
import { retentionRouter } from "./modules/retention/retention.routes.js";
import { eventsAdminRouter } from "./modules/events/eventsAdmin.routes.js";

export function createApp() {
  const app = express();

  // No CORS middleware (code review): this is an internal server-to-server service, called
  // only by the BFF and domain services with a static bearer token that must never reach a
  // browser. There is no legitimate cross-origin browser caller to configure for.
  app.use(helmet());
  app.use(requestId);
  app.use(metricsMiddleware);
  app.use(
    pinoHttp({
      logger,
      genReqId: (req) => req.requestId,
      customLogLevel: (req, res, err) => {
        if (err || res.statusCode >= 500) return "error";
        if (res.statusCode >= 400) return "warn";
        return "info";
      },
      // Authorization is deleted by authenticateStaticToken before this fires on most
      // routes, but health/unauthenticated routes never carry it into logs either way.
      serializers: {
        req: (req) => ({ method: req.method, url: req.url, id: req.id })
      }
    })
  );
  app.use(express.json({ limit: env.maxJsonBodySize }));

  app.use(healthRouter);
  app.use(metricsRouter);

  app.use("/internal/notification-events", eventsRouter);
  app.use("/internal/notifications", notificationsRouter);
  app.use("/internal/devices", devicesRouter);
  app.use("/internal/presence", presenceRouter);
  app.use("/internal/preferences", preferencesRouter);
  app.use("/internal/templates", templatesRouter);
  app.use("/internal/dlq", dlqRouter);
  app.use("/internal/deliveries", deliveriesRouter);
  app.use("/internal/analytics", analyticsRouter);
  app.use("/internal/policies", policiesRouter);
  app.use("/internal/digest-subscriptions", digestSubscriptionsRouter);
  app.use("/internal/digest-subscriptions-admin", digestsAdminRouter);
  app.use("/internal/webhook-endpoints", webhookEndpointsRouter);
  app.use("/internal/retention", retentionRouter);
  app.use("/internal/events-admin", eventsAdminRouter);
  app.use(queueHealthRouter);

  app.use(notFound);
  app.use(errorHandler);

  return app;
}
