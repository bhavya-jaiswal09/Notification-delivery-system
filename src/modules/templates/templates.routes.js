import { Router } from "express";
import { z } from "zod";
import { authenticateStaticToken } from "../../middleware/authenticateStaticToken.js";
import { trustedScope } from "../../middleware/trustedScope.js";
import { createRateLimiter, scopeByTenantOrPlatform } from "../../middleware/rateLimit.js";
import { env } from "../../config/env.js";
import { ok, fail } from "../../utils/respond.js";
import {
  findOrCreateTemplate,
  createDraftVersion,
  updateDraftVersion,
  publishVersion,
  archiveVersion,
  rollbackToVersion,
  getTemplateWithVersions,
  listTemplates
} from "./templates.repository.js";
import { renderTemplateString, validateTemplateVariables, TemplateVariableError } from "../../orchestration/templateResolver.js";
import db from "../../config/database.js";

export const templatesRouter = Router();

templatesRouter.use(authenticateStaticToken, trustedScope);

const draftSchema = z.object({
  template_code: z.string().min(1).max(255),
  event_code: z.string().min(1).max(255),
  channel: z.enum(["IN_APP", "PUSH", "EMAIL", "SMS", "WHATSAPP", "WEBHOOK"]),
  subject_template: z.string().optional(),
  title_template: z.string().optional(),
  body_template: z.string().min(1),
  variable_schema: z.record(z.any()).default({}),
  channel_metadata: z.record(z.any()).default({})
});

templatesRouter.get("/", async (req, res, next) => {
  try {
    const items = await listTemplates({
      tenantId: req.context.tenantId,
      organizationId: req.context.organizationId
    });
    return ok(res, items);
  } catch (error) {
    next(error);
  }
});

templatesRouter.get("/:id", async (req, res, next) => {
  try {
    const template = await getTemplateWithVersions(req.params.id);
    if (!template) return fail(res, 404, "Template not found");
    return ok(res, template);
  } catch (error) {
    next(error);
  }
});

templatesRouter.post("/drafts", async (req, res, next) => {
  try {
    const parsed = draftSchema.safeParse(req.body);
    if (!parsed.success) return fail(res, 422, "Invalid template draft", { errors: parsed.error.flatten() });
    const body = parsed.data;

    const template = await findOrCreateTemplate({
      tenantId: req.context.tenantId,
      organizationId: req.context.organizationId,
      templateCode: body.template_code,
      eventCode: body.event_code,
      channel: body.channel
    });

    const version = await createDraftVersion({
      templateId: template.id,
      subjectTemplate: body.subject_template,
      titleTemplate: body.title_template,
      bodyTemplate: body.body_template,
      variableSchema: body.variable_schema,
      channelMetadata: body.channel_metadata,
      createdBy: req.context.userId
    });

    return ok(res, { template, version }, "Draft created", 201);
  } catch (error) {
    next(error);
  }
});

templatesRouter.patch("/versions/:versionId", async (req, res, next) => {
  try {
    const version = await updateDraftVersion(req.params.versionId, {
      subjectTemplate: req.body.subject_template,
      titleTemplate: req.body.title_template,
      bodyTemplate: req.body.body_template,
      variableSchema: req.body.variable_schema,
      channelMetadata: req.body.channel_metadata
    });
    if (!version) return fail(res, 409, "Version not found or not editable (only DRAFT versions can be edited)");
    return ok(res, version, "Draft updated");
  } catch (error) {
    next(error);
  }
});

const templatePreviewRateLimit = createRateLimiter({
  keyPrefix: "template-preview",
  limitPerMinute: env.rateLimitGeneralPerMinute,
  keyFn: scopeByTenantOrPlatform
});

templatesRouter.post("/versions/:versionId/preview", templatePreviewRateLimit, async (req, res, next) => {
  try {
    const data = req.body.data || {};
    // Preview reads the version directly rather than requiring publish first.
    const { rows } = await db.query(
      `SELECT * FROM notification_template_versions WHERE id = $1`,
      [req.params.versionId]
    );
    const version = rows[0];
    if (!version) return fail(res, 404, "Version not found");

    validateTemplateVariables(version.variable_schema, data);
    const rendered = {
      subject: version.subject_template ? renderTemplateString(version.subject_template, data) : null,
      title: version.title_template ? renderTemplateString(version.title_template, data) : null,
      body: renderTemplateString(version.body_template, data)
    };
    return ok(res, rendered);
  } catch (error) {
    if (error instanceof TemplateVariableError) {
      return fail(res, 422, error.message, { code: "MISSING_REQUIRED_VARIABLE" });
    }
    next(error);
  }
});

templatesRouter.post("/versions/:versionId/publish", async (req, res, next) => {
  try {
    const version = await publishVersion(req.params.versionId);
    if (!version) return fail(res, 409, "Version not found or not in DRAFT status");
    return ok(res, version, "Version published");
  } catch (error) {
    next(error);
  }
});

templatesRouter.post("/versions/:versionId/archive", async (req, res, next) => {
  try {
    const version = await archiveVersion(req.params.versionId);
    if (!version) return fail(res, 409, "Version not found or already archived");
    return ok(res, version, "Version archived");
  } catch (error) {
    next(error);
  }
});

templatesRouter.post("/:id/rollback", async (req, res, next) => {
  try {
    const versionNumber = Number(req.body.version_number);
    if (!Number.isInteger(versionNumber)) {
      return fail(res, 422, "version_number is required");
    }
    const version = await rollbackToVersion(req.params.id, versionNumber);
    if (!version) return fail(res, 404, "Version not found");
    return ok(res, version, "Rolled back");
  } catch (error) {
    next(error);
  }
});
