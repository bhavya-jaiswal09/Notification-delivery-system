import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import supertest from "supertest";
import { createApp } from "../../src/app.js";
import { tenantHeaders, truncateAll, closeAll } from "./helpers.js";
import { resolveUserPreference, resolveEffectiveChannels } from "../../src/orchestration/preferenceResolver.js";

let request;

before(() => {
  request = supertest(createApp());
});

beforeEach(truncateAll);

after(closeAll);

test("PUT /internal/preferences requires X-Software-Id", async () => {
  const res = await request
    .put("/internal/preferences")
    .set(tenantHeaders({ userId: 104 }))
    .send({});
  assert.equal(res.status, 400);
});

test("GET /internal/preferences requires X-Software-Id", async () => {
  const res = await request.get("/internal/preferences").set(tenantHeaders({ userId: 104 }));
  assert.equal(res.status, 400);
});

test("a CRM preference update does not affect what GET returns for HRMS", async () => {
  const putRes = await request
    .put("/internal/preferences")
    .set(tenantHeaders({ userId: 104, softwareId: "crm" }))
    .send({ push_enabled: false, email_enabled: false, in_app_enabled: true });
  assert.equal(putRes.status, 200);
  assert.equal(putRes.body.data.software_id, "crm");
  assert.equal(putRes.body.data.push_enabled, false);

  const crmList = await request.get("/internal/preferences").set(tenantHeaders({ userId: 104, softwareId: "crm" }));
  assert.equal(crmList.body.data.length, 1);
  assert.equal(crmList.body.data[0].push_enabled, false);

  const hrmsList = await request.get("/internal/preferences").set(tenantHeaders({ userId: 104, softwareId: "hrms" }));
  assert.equal(hrmsList.body.data.length, 0); // HRMS has no row of its own yet - unaffected by CRM's write
});

test("CRM and HRMS can each independently save their own preferences for the same user", async () => {
  await request
    .put("/internal/preferences")
    .set(tenantHeaders({ userId: 104, softwareId: "crm" }))
    .send({ push_enabled: false });
  await request
    .put("/internal/preferences")
    .set(tenantHeaders({ userId: 104, softwareId: "hrms" }))
    .send({ push_enabled: true });

  const crmList = await request.get("/internal/preferences").set(tenantHeaders({ userId: 104, softwareId: "crm" }));
  const hrmsList = await request.get("/internal/preferences").set(tenantHeaders({ userId: 104, softwareId: "hrms" }));

  assert.equal(crmList.body.data[0].push_enabled, false);
  assert.equal(hrmsList.body.data[0].push_enabled, true);
});

test("resolveUserPreference: a CRM-scoped preference row does not apply to an HRMS event for the same user", async () => {
  await request
    .put("/internal/preferences")
    .set(tenantHeaders({ userId: 104, softwareId: "crm" }))
    .send({ push_enabled: false, email_enabled: true, in_app_enabled: true });

  const crmPref = await resolveUserPreference({ tenantId: 12, organizationId: 4, softwareId: "crm", userId: 104, eventCode: "crm.lead.assigned", category: null });
  assert.equal(crmPref.push_enabled, false);

  const hrmsPref = await resolveUserPreference({ tenantId: 12, organizationId: 4, softwareId: "hrms", userId: 104, eventCode: "hrms.leave.approved", category: null });
  assert.equal(hrmsPref.push_enabled, true); // falls back to the platform default, not CRM's row
});

test("resolveUserPreference falls back to a platform-wide (NULL-software) row when no software-specific row exists", async () => {
  // The HTTP route requires X-Software-Id (see the 400 tests above) - a platform-wide/
  // cross-software row can still exist (e.g. seeded another way), so exercise that fallback
  // directly against the repository/resolver rather than through the route.
  const { upsertPreferences } = await import("../../src/modules/preferences/preferences.repository.js");
  await upsertPreferences({
    tenantId: 12,
    organizationId: 4,
    softwareId: null,
    userId: 104,
    emailEnabled: true,
    pushEnabled: false,
    inAppEnabled: true
  });

  const pref = await resolveUserPreference({ tenantId: 12, organizationId: 4, softwareId: "crm", userId: 104, eventCode: "crm.lead.assigned", category: null });
  assert.equal(pref.push_enabled, false); // no CRM-specific row - falls back to the NULL-software default
});

test("a software-specific row takes precedence over a platform-wide (NULL-software) row", async () => {
  const { upsertPreferences } = await import("../../src/modules/preferences/preferences.repository.js");
  await upsertPreferences({ tenantId: 12, organizationId: 4, softwareId: null, userId: 104, emailEnabled: true, pushEnabled: false, inAppEnabled: true });
  await upsertPreferences({ tenantId: 12, organizationId: 4, softwareId: "crm", userId: 104, emailEnabled: true, pushEnabled: true, inAppEnabled: true });

  const pref = await resolveUserPreference({ tenantId: 12, organizationId: 4, softwareId: "crm", userId: 104, eventCode: "crm.lead.assigned", category: null });
  assert.equal(pref.push_enabled, true); // CRM's own row wins over the platform default
});

test("mandatory policy still bypasses a software-scoped opt-out (unaffected by the software-scoping change)", () => {
  const channels = resolveEffectiveChannels({
    policy: { push_enabled: true, in_app_enabled: true, email_enabled: false, sms_enabled: false, whatsapp_enabled: false, mandatory: true },
    preference: { push_enabled: false, in_app_enabled: true, email_enabled: false, sms_enabled: false, whatsapp_enabled: false }
  });
  assert.ok(channels.includes("PUSH"));
});
