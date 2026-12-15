import db from "../config/database.js";

/**
 * Resolves the published template version for event_code+channel:
 * organization published override -> tenant published override -> platform default.
 * Returns null if no published template exists for this event/channel (caller decides
 * whether that's fatal - e.g. IN_APP can fall back to raw event data).
 */
export async function resolveTemplate({ tenantId, organizationId, eventCode, channel }) {
  const { rows } = await db.query(
    `SELECT t.id AS template_id, t.template_code, v.*
     FROM notification_templates t
     JOIN notification_template_versions v ON v.id = t.current_published_version_id
     WHERE t.event_code = $1 AND t.channel = $2
       AND (
         (t.tenant_id = $3 AND t.organization_id = $4) OR
         (t.tenant_id = $3 AND t.organization_id IS NULL) OR
         (t.tenant_id IS NULL AND t.organization_id IS NULL)
       )
       AND v.status = 'PUBLISHED'
     ORDER BY
       (t.tenant_id IS NOT NULL AND t.organization_id IS NOT NULL) DESC,
       (t.tenant_id IS NOT NULL) DESC
     LIMIT 1`,
    [eventCode, channel, tenantId, organizationId]
  );
  return rows[0] || null;
}

class TemplateVariableError extends Error {
  constructor(message) {
    super(message);
    this.name = "TemplateVariableError";
  }
}

/** Validates data against the template's typed variable schema. Missing required vars fail explicitly. */
export function validateTemplateVariables(variableSchema, data) {
  const errors = [];
  for (const [key, spec] of Object.entries(variableSchema || {})) {
    const value = data[key];
    if (spec.required && (value === undefined || value === null)) {
      errors.push(`Missing required variable: ${key}`);
      continue;
    }
    if (value !== undefined && value !== null && spec.type) {
      const actualType = Array.isArray(value) ? "array" : typeof value;
      if (spec.type !== actualType) {
        errors.push(`Variable ${key} expected type ${spec.type} but got ${actualType}`);
      }
    }
  }
  if (errors.length > 0) {
    throw new TemplateVariableError(errors.join("; "));
  }
}

/**
 * Safe restricted rendering: only {{variable}} substitution, no eval, no arbitrary JS.
 * A missing variable never silently renders as "undefined" - validateTemplateVariables
 * must be called first to guarantee required variables are present.
 */
export function renderTemplateString(templateString, data) {
  if (!templateString) return templateString;
  return templateString.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (match, key) => {
    if (!(key in data) || data[key] === undefined || data[key] === null) {
      throw new TemplateVariableError(`Missing value for template variable: ${key}`);
    }
    return String(data[key]);
  });
}

export { TemplateVariableError };
