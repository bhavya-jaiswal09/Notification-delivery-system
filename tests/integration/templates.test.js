import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import supertest from "supertest";
import { createApp } from "../../src/app.js";
import { AUTH_HEADERS, truncateAll, closeAll } from "./helpers.js";
import db from "../../src/config/database.js";

let request;

before(() => {
  request = supertest(createApp());
});

beforeEach(truncateAll);

after(closeAll);

test("draft -> publish -> published version is immutable at the DB layer", async () => {
  const draftRes = await request
    .post("/internal/templates/drafts")
    .set(AUTH_HEADERS)
    .send({
      template_code: "lead_assigned_in_app",
      event_code: "crm.lead.assigned",
      channel: "IN_APP",
      title_template: "New lead: {{lead_name}}",
      body_template: "{{lead_name}} was assigned to you",
      variable_schema: { lead_name: { type: "string", required: true } }
    });
  assert.equal(draftRes.status, 201);
  const versionId = draftRes.body.data.version.id;

  const publishRes = await request.post(`/internal/templates/versions/${versionId}/publish`).set(AUTH_HEADERS);
  assert.equal(publishRes.status, 200);
  assert.equal(publishRes.body.data.status, "PUBLISHED");

  await assert.rejects(
    db.query(`UPDATE notification_template_versions SET body_template = 'changed' WHERE id = $1`, [versionId]),
    /Cannot mutate content of a PUBLISHED template version/
  );
});

test("preview fails explicitly (never renders 'undefined') when a required variable is missing", async () => {
  const draftRes = await request
    .post("/internal/templates/drafts")
    .set(AUTH_HEADERS)
    .send({
      template_code: "lead_assigned_in_app_2",
      event_code: "crm.lead.assigned2",
      channel: "IN_APP",
      body_template: "Hello {{lead_name}}",
      variable_schema: { lead_name: { type: "string", required: true } }
    });
  const versionId = draftRes.body.data.version.id;

  const previewRes = await request
    .post(`/internal/templates/versions/${versionId}/preview`)
    .set(AUTH_HEADERS)
    .send({ data: {} });

  assert.equal(previewRes.status, 422);
  assert.equal(previewRes.body.code, "MISSING_REQUIRED_VARIABLE");
});

test("organization-scoped template resolves over the platform default", async () => {
  // Platform default (no tenant/org)
  await request.post("/internal/templates/drafts").set(AUTH_HEADERS).send({
    template_code: "platform_default",
    event_code: "crm.lead.assigned3",
    channel: "IN_APP",
    body_template: "Platform default body"
  });
  const platformVersionId = (
    await db.query(`SELECT id FROM notification_template_versions ORDER BY id LIMIT 1`)
  ).rows[0].id;
  await request.post(`/internal/templates/versions/${platformVersionId}/publish`).set(AUTH_HEADERS);

  // Org-scoped override
  await request
    .post("/internal/templates/drafts")
    .set({ ...AUTH_HEADERS, "X-Tenant-Id": "12", "X-Organization-Id": "4" })
    .send({
      template_code: "org_override",
      event_code: "crm.lead.assigned3",
      channel: "IN_APP",
      body_template: "Org-specific body"
    });
  const orgVersionId = (
    await db.query(`SELECT id FROM notification_template_versions ORDER BY id DESC LIMIT 1`)
  ).rows[0].id;
  await request.post(`/internal/templates/versions/${orgVersionId}/publish`).set(AUTH_HEADERS);

  const { resolveTemplate } = await import("../../src/orchestration/templateResolver.js");
  const resolved = await resolveTemplate({
    tenantId: 12,
    organizationId: 4,
    eventCode: "crm.lead.assigned3",
    channel: "IN_APP"
  });
  assert.equal(resolved.body_template, "Org-specific body");
});
