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

test("H4: a JSON body under the configured limit is accepted", async () => {
  const res = await request
    .post("/internal/notification-events")
    .set(tenantHeaders())
    .send({
      event_id: "evt_small",
      event_code: "crm.lead.assigned",
      event_version: 1,
      source_service: "lead-service",
      recipients: [{ user_id: 104 }],
      data: { lead_id: 981 }
    });
  assert.equal(res.status, 202);
});

test("H4: a JSON body over NOTIFICATION_MAX_JSON_BODY_SIZE is rejected with 413 in the standard envelope", async () => {
  const oversizedPadding = "x".repeat(300 * 1024); // .env.test does not override the 256kb default
  const res = await request
    .post("/internal/notification-events")
    .set(tenantHeaders())
    .send({
      event_id: "evt_big",
      event_code: "crm.lead.assigned",
      event_version: 1,
      source_service: "lead-service",
      recipients: [{ user_id: 104 }],
      data: { lead_id: 981, padding: oversizedPadding }
    });
  assert.equal(res.status, 413);
  assert.equal(res.body.success, false);
  assert.equal(res.body.code, "PAYLOAD_TOO_LARGE");
});
