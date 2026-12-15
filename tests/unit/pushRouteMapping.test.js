import { test } from "node:test";
import assert from "node:assert/strict";
import { resolvePushRoute } from "../../src/orchestration/pushRouteMapping.js";

test("crm.lead.* maps to lead_activity with a normalized leadId (any action, not just assigned)", () => {
  assert.deepEqual(resolvePushRoute({ eventCode: "crm.lead.assigned", entityType: "lead", entityId: "981" }), {
    type: "lead_activity",
    entityParams: { leadId: "981" }
  });
  assert.deepEqual(resolvePushRoute({ eventCode: "crm.lead.updated", entityType: "lead", entityId: "981" }), {
    type: "lead_activity",
    entityParams: { leadId: "981" }
  });
});

test("crm.followup.<action> maps to the matching mobile type, exactly the mobile app's own known set", () => {
  assert.equal(resolvePushRoute({ eventCode: "crm.followup.upcoming", entityType: "followup", entityId: "55" }).type, "followup_upcoming");
  assert.equal(resolvePushRoute({ eventCode: "crm.followup.overdue", entityType: "followup", entityId: "55" }).type, "followup_overdue");
  assert.equal(resolvePushRoute({ eventCode: "crm.followup.assigned", entityType: "followup", entityId: "55" }).type, "followup_assigned");
});

test("crm.followup.<action> normalizes entityId into followupId, not leadId", () => {
  const result = resolvePushRoute({ eventCode: "crm.followup.upcoming", entityType: "followup", entityId: "55" });
  assert.deepEqual(result.entityParams, { followupId: "55" });
});

test("an unrecognized followup action falls back to unmapped (type: null) rather than guessing a new mobile type", () => {
  const result = resolvePushRoute({ eventCode: "crm.followup.snoozed", entityType: "followup", entityId: "55" });
  assert.equal(result.type, null);
});

test("a non-crm software (e.g. hrms) is never mapped - no CRM mobile screen exists for it", () => {
  const result = resolvePushRoute({ eventCode: "hrms.leave.approved", entityType: "leave", entityId: "9" });
  assert.equal(result.type, null);
  assert.deepEqual(result.entityParams, {});
});

test("an unrecognized crm entity is left unmapped (type: null), never a guessed/invented mobile type", () => {
  const result = resolvePushRoute({ eventCode: "crm.deal.closed", entityType: "deal", entityId: "3" });
  assert.equal(result.type, null);
});

test("no entityId -> no entityParams at all, regardless of mapped type", () => {
  const result = resolvePushRoute({ eventCode: "crm.lead.assigned", entityType: "lead", entityId: null });
  assert.deepEqual(result.entityParams, {});
});

test("an entityType that doesn't match the mapped entity's own kind produces no entityParams (e.g. a lead event with an unexpected entityType)", () => {
  const result = resolvePushRoute({ eventCode: "crm.lead.assigned", entityType: "something_else", entityId: "981" });
  assert.equal(result.type, "lead_activity");
  assert.deepEqual(result.entityParams, {});
});

test("a malformed/empty event_code never throws", () => {
  assert.doesNotThrow(() => resolvePushRoute({ eventCode: "", entityType: null, entityId: null }));
  assert.doesNotThrow(() => resolvePushRoute({ eventCode: undefined, entityType: null, entityId: null }));
  assert.equal(resolvePushRoute({ eventCode: "", entityType: null, entityId: null }).type, null);
});
