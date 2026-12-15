import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import supertest from "supertest";
import { createApp } from "../../src/app.js";
import { AUTH_HEADERS, tenantHeaders, truncateAll, closeAll } from "./helpers.js";
import { resolveEventPolicy } from "../../src/orchestration/eventPolicyResolver.js";

let request;

before(() => {
  request = supertest(createApp());
});

beforeEach(truncateAll);

after(closeAll);

// tenantHeaders() cannot express "tenant set, organization omitted" - its organizationId
// parameter defaults to 4 whenever the caller passes `undefined` (JS destructuring default
// semantics), so a tenant-only override needs its own header builder here.
function tenantOnlyHeaders(tenantId) {
  return { ...AUTH_HEADERS, "X-Tenant-Id": String(tenantId) };
}

const BASE_POLICY = {
  event_code: "crm.lead.assigned",
  priority: "HIGH",
  enabled: true,
  push_enabled: true,
  in_app_enabled: true,
  email_enabled: false,
  mandatory: false
};

test("PUT /internal/policies with no tenant/org headers creates a platform-default policy", async () => {
  const res = await request.put("/internal/policies").set(AUTH_HEADERS).send(BASE_POLICY);
  assert.equal(res.status, 200);
  assert.equal(res.body.data.tenant_id, null);
  assert.equal(res.body.data.organization_id, null);
  assert.equal(res.body.data.priority, "HIGH");
});

test("GET /internal/policies with no tenant/org headers lists only platform-default rows", async () => {
  await request.put("/internal/policies").set(AUTH_HEADERS).send(BASE_POLICY);
  await request.put("/internal/policies").set(tenantHeaders()).send({ ...BASE_POLICY, event_code: "crm.lead.updated" });

  const res = await request.get("/internal/policies").set(AUTH_HEADERS);
  assert.equal(res.body.data.length, 1);
  assert.equal(res.body.data[0].event_code, "crm.lead.assigned");
});

test("a tenant-level policy is scoped to that tenant only, invisible to a different tenant's list", async () => {
  await request.put("/internal/policies").set(tenantOnlyHeaders(12)).send(BASE_POLICY);

  const sameTenant = await request.get("/internal/policies").set(tenantOnlyHeaders(12));
  assert.equal(sameTenant.body.data.length, 1);

  const otherTenant = await request.get("/internal/policies").set(tenantOnlyHeaders(999));
  assert.equal(otherTenant.body.data.length, 0);
});

test("PUT is idempotent per (tenant, org, event_code) - a second PUT updates, not duplicates", async () => {
  await request.put("/internal/policies").set(tenantHeaders()).send(BASE_POLICY);
  const second = await request.put("/internal/policies").set(tenantHeaders()).send({ ...BASE_POLICY, priority: "CRITICAL" });
  assert.equal(second.body.data.priority, "CRITICAL");

  const list = await request.get("/internal/policies").set(tenantHeaders());
  assert.equal(list.body.data.length, 1);
  assert.equal(list.body.data[0].priority, "CRITICAL");
});

test("PUT rejects an invalid payload (422)", async () => {
  const res = await request.put("/internal/policies").set(tenantHeaders()).send({ event_code: "", priority: "NOT_A_PRIORITY" });
  assert.equal(res.status, 422);
});

test("resolveEventPolicy: organization override wins over tenant override and platform default", async () => {
  await request.put("/internal/policies").set(AUTH_HEADERS).send({ ...BASE_POLICY, priority: "LOW" });
  await request.put("/internal/policies").set(tenantOnlyHeaders(12)).send({ ...BASE_POLICY, priority: "NORMAL" });
  await request.put("/internal/policies").set(tenantHeaders()).send({ ...BASE_POLICY, priority: "CRITICAL" });

  const resolved = await resolveEventPolicy({ tenantId: 12, organizationId: 4, eventCode: "crm.lead.assigned" });
  assert.equal(resolved.priority, "CRITICAL");
});

test("resolveEventPolicy: tenant override wins over platform default when no org-level row exists", async () => {
  await request.put("/internal/policies").set(AUTH_HEADERS).send({ ...BASE_POLICY, priority: "LOW" });
  await request.put("/internal/policies").set(tenantOnlyHeaders(12)).send({ ...BASE_POLICY, priority: "NORMAL" });

  const resolved = await resolveEventPolicy({ tenantId: 12, organizationId: 4, eventCode: "crm.lead.assigned" });
  assert.equal(resolved.priority, "NORMAL");
});

test("resolveEventPolicy: falls back to the platform-default row when no tenant/org override exists", async () => {
  await request.put("/internal/policies").set(AUTH_HEADERS).send({ ...BASE_POLICY, priority: "LOW" });

  const resolved = await resolveEventPolicy({ tenantId: 12, organizationId: 4, eventCode: "crm.lead.assigned" });
  assert.equal(resolved.priority, "LOW");
});

test("resolveEventPolicy: falls back to the hardcoded safe default when NO policy row exists at all for this event_code", async () => {
  const resolved = await resolveEventPolicy({ tenantId: 12, organizationId: 4, eventCode: "crm.never_configured" });
  assert.equal(resolved.enabled, true);
  assert.equal(resolved.push_enabled, true);
  assert.equal(resolved.mandatory, false);
});

test("resolveEventPolicy: a different tenant's override never leaks into this tenant's resolution", async () => {
  await request.put("/internal/policies").set(tenantOnlyHeaders(999)).send({ ...BASE_POLICY, priority: "CRITICAL" });

  const resolved = await resolveEventPolicy({ tenantId: 12, organizationId: 4, eventCode: "crm.lead.assigned" });
  assert.equal(resolved.enabled, true); // hardcoded default, not tenant 999's CRITICAL override
  assert.notEqual(resolved.priority, "CRITICAL");
});

// --- GET /internal/policies/resolve (admin resolution-preview endpoint) ---

test("GET /internal/policies/resolve requires event_code", async () => {
  const res = await request.get("/internal/policies/resolve").set(tenantHeaders());
  assert.equal(res.status, 422);
});

test("GET /internal/policies/resolve returns exactly what the real resolver (resolveEventPolicy) would return - organization override wins", async () => {
  await request.put("/internal/policies").set(AUTH_HEADERS).send({ ...BASE_POLICY, priority: "LOW" });
  await request.put("/internal/policies").set(tenantOnlyHeaders(12)).send({ ...BASE_POLICY, priority: "NORMAL" });
  await request.put("/internal/policies").set(tenantHeaders()).send({ ...BASE_POLICY, priority: "CRITICAL" });

  const res = await request.get("/internal/policies/resolve?event_code=crm.lead.assigned").set(tenantHeaders());
  assert.equal(res.status, 200);
  assert.equal(res.body.data.priority, "CRITICAL");
});

test("GET /internal/policies/resolve on a platform-wide (no tenant/org) request resolves the platform default", async () => {
  await request.put("/internal/policies").set(AUTH_HEADERS).send({ ...BASE_POLICY, priority: "LOW" });
  const res = await request.get("/internal/policies/resolve?event_code=crm.lead.assigned").set(AUTH_HEADERS);
  assert.equal(res.status, 200);
  assert.equal(res.body.data.priority, "LOW");
});
