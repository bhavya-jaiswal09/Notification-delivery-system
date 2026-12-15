import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import supertest from "supertest";
import { createApp } from "../../src/app.js";
import { tenantHeaders, truncateAll, closeAll } from "./helpers.js";

let request;

before(() => {
  request = supertest(createApp());
});

beforeEach(truncateAll);

after(closeAll);

test("H7: create -> list -> update -> deactivate a digest subscription", async () => {
  const createRes = await request
    .post("/internal/digest-subscriptions")
    .set(tenantHeaders({ userId: 104, softwareId: "crm" }))
    .send({ digest_code: "daily_summary", frequency: "DAILY", timezone: "Asia/Kolkata", preferred_time: "09:00", channels: ["IN_APP"] });
  assert.equal(createRes.status, 201);
  assert.equal(createRes.body.data.frequency, "DAILY");
  const id = createRes.body.data.id;

  const listRes = await request.get("/internal/digest-subscriptions").set(tenantHeaders({ userId: 104, softwareId: "crm" }));
  assert.equal(listRes.body.data.length, 1);

  const patchRes = await request
    .patch(`/internal/digest-subscriptions/${id}`)
    .set(tenantHeaders({ userId: 104, softwareId: "crm" }))
    .send({ preferred_time: "18:00" });
  assert.equal(patchRes.status, 200);
  assert.equal(patchRes.body.data.preferred_time, "18:00:00");

  const deleteRes = await request.delete(`/internal/digest-subscriptions/${id}`).set(tenantHeaders({ userId: 104, softwareId: "crm" }));
  assert.equal(deleteRes.status, 200);
  assert.equal(deleteRes.body.data.active, false);
});

test("H7: rejects an invalid IANA timezone", async () => {
  const res = await request
    .post("/internal/digest-subscriptions")
    .set(tenantHeaders({ userId: 104, softwareId: "crm" }))
    .send({ digest_code: "daily_summary", frequency: "DAILY", timezone: "Not/A_Zone" });
  assert.equal(res.status, 422);
  assert.equal(res.body.code, "INVALID_TIMEZONE");
});

test("H7: WEEKLY frequency requires preferred_day_of_week", async () => {
  const res = await request
    .post("/internal/digest-subscriptions")
    .set(tenantHeaders({ userId: 104, softwareId: "crm" }))
    .send({ digest_code: "weekly_summary", frequency: "WEEKLY", timezone: "UTC" });
  assert.equal(res.status, 422);
  assert.equal(res.body.code, "MISSING_PREFERRED_DAY");
});

test("H7: rejects an unsupported channel", async () => {
  const res = await request
    .post("/internal/digest-subscriptions")
    .set(tenantHeaders({ userId: 104, softwareId: "crm" }))
    .send({ digest_code: "daily_summary", frequency: "DAILY", channels: ["FAX"] });
  assert.equal(res.status, 422);
});

test("digest subscription routes require X-Software-Id", async () => {
  const res = await request
    .post("/internal/digest-subscriptions")
    .set(tenantHeaders({ userId: 104 }))
    .send({ digest_code: "daily_summary", frequency: "DAILY" });
  assert.equal(res.status, 400);
});

test("a CRM digest subscription is invisible to an HRMS-scoped list for the same user", async () => {
  await request
    .post("/internal/digest-subscriptions")
    .set(tenantHeaders({ userId: 104, softwareId: "crm" }))
    .send({ digest_code: "daily_summary", frequency: "DAILY" });

  const crmList = await request.get("/internal/digest-subscriptions").set(tenantHeaders({ userId: 104, softwareId: "crm" }));
  assert.equal(crmList.body.data.length, 1);

  const hrmsList = await request.get("/internal/digest-subscriptions").set(tenantHeaders({ userId: 104, softwareId: "hrms" }));
  assert.equal(hrmsList.body.data.length, 0);
});

test("CRM and HRMS can each independently have their own digest subscription with the same digest_code for the same user", async () => {
  const crmRes = await request
    .post("/internal/digest-subscriptions")
    .set(tenantHeaders({ userId: 104, softwareId: "crm" }))
    .send({ digest_code: "daily_summary", frequency: "DAILY", preferred_time: "09:00" });
  const hrmsRes = await request
    .post("/internal/digest-subscriptions")
    .set(tenantHeaders({ userId: 104, softwareId: "hrms" }))
    .send({ digest_code: "daily_summary", frequency: "WEEKLY", preferred_day_of_week: 1 });

  assert.equal(crmRes.status, 201);
  assert.equal(hrmsRes.status, 201);
  assert.notEqual(crmRes.body.data.id, hrmsRes.body.data.id);
});

test("H7: a user cannot see or modify another user's digest subscription", async () => {
  const createRes = await request
    .post("/internal/digest-subscriptions")
    .set(tenantHeaders({ userId: 104, softwareId: "crm" }))
    .send({ digest_code: "daily_summary", frequency: "DAILY" });
  const id = createRes.body.data.id;

  const otherUserPatch = await request
    .patch(`/internal/digest-subscriptions/${id}`)
    .set(tenantHeaders({ userId: 999, softwareId: "crm" }))
    .send({ preferred_time: "10:00" });
  assert.equal(otherUserPatch.status, 404);
});
