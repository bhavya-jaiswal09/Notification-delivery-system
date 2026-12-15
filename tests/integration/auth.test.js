import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import supertest from "supertest";
import { createApp } from "../../src/app.js";
import { AUTH_HEADERS, tenantHeaders, truncateAll, closeAll } from "./helpers.js";

let request;

before(() => {
  request = supertest(createApp());
});

beforeEach(truncateAll);

after(closeAll);

const validEvent = () => ({
  event_id: `evt_${Date.now()}_${Math.random().toString(36).slice(2)}`,
  event_code: "crm.lead.assigned",
  event_version: 1,
  source_service: "lead-service",
  recipients: [{ user_id: 104 }],
  data: { lead_id: 981, lead_name: "Rahul Sharma" }
});

test("missing static token is rejected", async () => {
  const res = await request.post("/internal/notification-events").send(validEvent());
  assert.equal(res.status, 401);
  assert.equal(res.body.success, false);
});

test("invalid static token is rejected", async () => {
  const res = await request
    .post("/internal/notification-events")
    .set("Authorization", "Bearer wrong-token")
    .send(validEvent());
  assert.equal(res.status, 401);
});

test("missing tenant is rejected on a tenant-owned operation", async () => {
  const res = await request.post("/internal/notification-events").set(AUTH_HEADERS).send(validEvent());
  assert.equal(res.status, 400);
  assert.equal(res.body.code, "TENANT_REQUIRED");
});

test("missing organization is rejected on a tenant-owned operation", async () => {
  const res = await request
    .post("/internal/notification-events")
    .set({ ...AUTH_HEADERS, "X-Tenant-Id": "12" })
    .send(validEvent());
  assert.equal(res.status, 400);
  assert.equal(res.body.code, "ORGANIZATION_REQUIRED");
});

test("user_id is nullable for a service/system actor", async () => {
  const res = await request
    .post("/internal/notification-events")
    .set(tenantHeaders())
    .send(validEvent());
  assert.equal(res.status, 202);
  assert.equal(res.body.success, true);
});

test("tenant A cannot see tenant B's in-app feed data", async () => {
  await request.post("/internal/notification-events").set(tenantHeaders()).send(validEvent());

  const tenantBUnread = await request
    .get("/internal/notifications/unread-count")
    .set(tenantHeaders({ tenantId: 999, organizationId: 999, userId: 104 }));
  assert.equal(tenantBUnread.status, 200);
  assert.equal(tenantBUnread.body.data.count, 0);
});
