import { z } from "zod";

// domain.entity.action, e.g. crm.lead.assigned
const EVENT_CODE_PATTERN = /^[a-z0-9]+\.[a-z0-9]+\.[a-z0-9_]+$/;

export const eventIngestionSchema = z.object({
  event_id: z.string().min(1).max(255),
  event_code: z.string().regex(EVENT_CODE_PATTERN, "event_code must match domain.entity.action"),
  event_version: z.number().int().positive(),
  source_service: z.string().min(1).max(100),
  occurred_at: z.string().datetime().optional(),
  actor_user_id: z.union([z.number().int().positive(), z.null()]).optional(),
  entity: z
    .object({
      type: z.string().min(1).max(100),
      id: z.string().min(1).max(255)
    })
    .optional(),
  recipients: z
    .array(
      z.object({
        user_id: z.number().int().positive(),
        // Optional - only needed when the EMAIL channel applies to this recipient (the
        // Asynchronous Email Service needs a real address; notification-service has no user
        // directory of its own). The event producer already looked the user up, so it's
        // cheaper to carry this through than to have notification-service look it up again.
        email: z.string().email().optional(),
        name: z.string().max(200).optional()
      })
    )
    .optional()
    .default([]),
  data: z.record(z.any()).default({})
});

export function validateEventIngestion(body) {
  return eventIngestionSchema.safeParse(body);
}
