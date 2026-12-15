import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import supertest from "supertest";
import { createApp } from "../../src/app.js";
import { tenantHeaders, truncateAll, closeAll } from "./helpers.js";
import db from "../../src/config/database.js";

let request;

before(() => {
  request = supertest(createApp());
});

beforeEach(truncateAll);

after(closeAll);

async function seedInAppNotification({ userId = 104, softwareId = null, title = "Test notification" } = {}) {
  const { rows: reqRows } = await db.query(
    `INSERT INTO notification_requests (tenant_id, organization_id, software_id, recipient_user_id, event_code, data)
     VALUES (12, 4, $1, $2, 'crm.lead.assigned', '{}') RETURNING id`,
    [softwareId, userId]
  );
  const { rows: delRows } = await db.query(
    `INSERT INTO notification_deliveries (request_id, tenant_id, organization_id, software_id, recipient_user_id, channel, status)
     VALUES ($1, 12, 4, $2, $3, 'IN_APP', 'SUCCEEDED') RETURNING id`,
    [reqRows[0].id, softwareId, userId]
  );
  const { rows } = await db.query(
    `INSERT INTO in_app_notifications (tenant_id, organization_id, software_id, user_id, notification_request_id, delivery_id, title)
     VALUES (12, 4, $1, $2, $3, $4, $5) RETURNING *`,
    [softwareId, userId, reqRows[0].id, delRows[0].id, title]
  );
  return rows[0];
}

test("create -> unread count -> read -> unread count reflects it", async () => {
  await seedInAppNotification();
  const before1 = await request.get("/internal/notifications/unread-count").set(tenantHeaders({ userId: 104 }));
  assert.equal(before1.body.data.count, 1);

  const item = (await request.get("/internal/notifications").set(tenantHeaders({ userId: 104 }))).body.data.items[0];
  const readRes = await request.patch(`/internal/notifications/${item.id}/read`).set(tenantHeaders({ userId: 104 }));
  assert.equal(readRes.status, 200);
  assert.ok(readRes.body.data.read_at);

  const after1 = await request.get("/internal/notifications/unread-count").set(tenantHeaders({ userId: 104 }));
  assert.equal(after1.body.data.count, 0);
});

test("read-all marks every unread notification as read", async () => {
  await seedInAppNotification();
  await seedInAppNotification();
  const res = await request.post("/internal/notifications/read-all").set(tenantHeaders({ userId: 104 }));
  assert.equal(res.body.data.updated, 2);

  const unread = await request.get("/internal/notifications/unread-count").set(tenantHeaders({ userId: 104 }));
  assert.equal(unread.body.data.count, 0);
});

test("dismiss removes a notification from the default feed view but keeps history", async () => {
  await seedInAppNotification();
  const item = (await request.get("/internal/notifications").set(tenantHeaders({ userId: 104 }))).body.data.items[0];

  const dismissRes = await request.patch(`/internal/notifications/${item.id}/dismiss`).set(tenantHeaders({ userId: 104 }));
  assert.equal(dismissRes.status, 200);
  assert.ok(dismissRes.body.data.dismissed_at);

  const unread = await request.get("/internal/notifications/unread-count").set(tenantHeaders({ userId: 104 }));
  assert.equal(unread.body.data.count, 0); // dismissed excluded from unread count

  const { rows } = await db.query("SELECT COUNT(*)::int AS count FROM in_app_notifications");
  assert.equal(rows[0].count, 1); // row still exists - dismiss is not delete
});

test("a user cannot read another user's notification (cross-user isolation)", async () => {
  await seedInAppNotification({ userId: 104 });
  const item = (await request.get("/internal/notifications").set(tenantHeaders({ userId: 104 }))).body.data.items[0];

  const res = await request.patch(`/internal/notifications/${item.id}/read`).set(tenantHeaders({ userId: 999 }));
  assert.equal(res.status, 404);
});

test("a CRM notification is never visible in an HRMS feed for the same tenant+org+user (cross-software isolation)", async () => {
  await seedInAppNotification({ userId: 104, softwareId: "crm", title: "Lead assigned" });
  await seedInAppNotification({ userId: 104, softwareId: "hrms", title: "Leave approved" });

  const crmFeed = await request
    .get("/internal/notifications")
    .set(tenantHeaders({ userId: 104, softwareId: "crm" }));
  assert.equal(crmFeed.body.data.items.length, 1);
  assert.equal(crmFeed.body.data.items[0].title, "Lead assigned");

  const hrmsFeed = await request
    .get("/internal/notifications")
    .set(tenantHeaders({ userId: 104, softwareId: "hrms" }));
  assert.equal(hrmsFeed.body.data.items.length, 1);
  assert.equal(hrmsFeed.body.data.items[0].title, "Leave approved");

  const crmUnread = await request
    .get("/internal/notifications/unread-count")
    .set(tenantHeaders({ userId: 104, softwareId: "crm" }));
  assert.equal(crmUnread.body.data.count, 1);
});

test("a tenant session (no X-User-Id) sees an organization-wide aggregate feed across all users", async () => {
  await seedInAppNotification({ userId: 104, title: "Lead assigned to 104" });
  await seedInAppNotification({ userId: 105, title: "Lead assigned to 105" });

  const feed = await request.get("/internal/notifications").set(tenantHeaders());
  assert.equal(feed.status, 200);
  assert.equal(feed.body.data.items.length, 2);

  const unread = await request.get("/internal/notifications/unread-count").set(tenantHeaders());
  assert.equal(unread.body.data.count, 2);
});

test("a tenant session's aggregate feed still respects software scoping", async () => {
  await seedInAppNotification({ userId: 104, softwareId: "crm", title: "Lead assigned" });
  await seedInAppNotification({ userId: 105, softwareId: "hrms", title: "Leave approved" });

  const crmFeed = await request.get("/internal/notifications").set(tenantHeaders({ softwareId: "crm" }));
  assert.equal(crmFeed.body.data.items.length, 1);
  assert.equal(crmFeed.body.data.items[0].title, "Lead assigned");
});

test("a tenant session still cannot mark a notification read - that stays a per-user action", async () => {
  await seedInAppNotification({ userId: 104 });
  const item = (await request.get("/internal/notifications").set(tenantHeaders())).body.data.items[0];

  const res = await request.patch(`/internal/notifications/${item.id}/read`).set(tenantHeaders());
  assert.equal(res.status, 400);
});

test("marking all read for one software does not affect another software's unread notifications", async () => {
  await seedInAppNotification({ userId: 104, softwareId: "crm" });
  await seedInAppNotification({ userId: 104, softwareId: "hrms" });

  const res = await request
    .post("/internal/notifications/read-all")
    .set(tenantHeaders({ userId: 104, softwareId: "crm" }));
  assert.equal(res.body.data.updated, 1);

  const hrmsUnread = await request
    .get("/internal/notifications/unread-count")
    .set(tenantHeaders({ userId: 104, softwareId: "hrms" }));
  assert.equal(hrmsUnread.body.data.count, 1);
});
