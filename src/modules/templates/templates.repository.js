import db from "../../config/database.js";

export async function findOrCreateTemplate({ tenantId, organizationId, templateCode, eventCode, channel }) {
  const existing = await db.query(
    `SELECT * FROM notification_templates
     WHERE COALESCE(tenant_id, -1) = COALESCE($1, -1)
       AND COALESCE(organization_id, -1) = COALESCE($2, -1)
       AND event_code = $3 AND channel = $4`,
    [tenantId ?? null, organizationId ?? null, eventCode, channel]
  );
  if (existing.rows.length > 0) return existing.rows[0];

  const { rows } = await db.query(
    `INSERT INTO notification_templates (tenant_id, organization_id, template_code, event_code, channel)
     VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [tenantId ?? null, organizationId ?? null, templateCode, eventCode, channel]
  );
  return rows[0];
}

export async function createDraftVersion({ templateId, subjectTemplate, titleTemplate, bodyTemplate, variableSchema, channelMetadata, createdBy }) {
  const { rows: maxRows } = await db.query(
    `SELECT COALESCE(MAX(version_number), 0) AS max_version FROM notification_template_versions WHERE template_id = $1`,
    [templateId]
  );
  const nextVersion = maxRows[0].max_version + 1;

  const { rows } = await db.query(
    `INSERT INTO notification_template_versions (
       template_id, version_number, status, subject_template, title_template, body_template,
       variable_schema, channel_metadata, created_by
     ) VALUES ($1,$2,'DRAFT',$3,$4,$5,$6,$7,$8)
     RETURNING *`,
    [templateId, nextVersion, subjectTemplate ?? null, titleTemplate ?? null, bodyTemplate, variableSchema ?? {}, channelMetadata ?? {}, createdBy ?? null]
  );
  return rows[0];
}

export async function updateDraftVersion(versionId, { subjectTemplate, titleTemplate, bodyTemplate, variableSchema, channelMetadata }) {
  const { rows } = await db.query(
    `UPDATE notification_template_versions
     SET subject_template = COALESCE($2, subject_template),
         title_template = COALESCE($3, title_template),
         body_template = COALESCE($4, body_template),
         variable_schema = COALESCE($5, variable_schema),
         channel_metadata = COALESCE($6, channel_metadata),
         updated_at = NOW()
     WHERE id = $1 AND status = 'DRAFT'
     RETURNING *`,
    [versionId, subjectTemplate, titleTemplate, bodyTemplate, variableSchema, channelMetadata]
  );
  return rows[0] || null;
}

export async function publishVersion(versionId) {
  return db.withTransaction(async (client) => {
    const { rows } = await client.query(
      `UPDATE notification_template_versions
       SET status = 'PUBLISHED', published_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND status = 'DRAFT'
       RETURNING *`,
      [versionId]
    );
    if (rows.length === 0) return null;
    const version = rows[0];

    await client.query(
      `UPDATE notification_templates SET current_published_version_id = $1, updated_at = NOW() WHERE id = $2`,
      [version.id, version.template_id]
    );
    return version;
  });
}

export async function archiveVersion(versionId) {
  const { rows } = await db.query(
    `UPDATE notification_template_versions
     SET status = 'ARCHIVED', archived_at = NOW(), updated_at = NOW()
     WHERE id = $1 AND status IN ('DRAFT', 'PUBLISHED')
     RETURNING *`,
    [versionId]
  );
  return rows[0] || null;
}

/** Rollback = republish an older already-PUBLISHED-then-superseded version as current. */
export async function rollbackToVersion(templateId, versionNumber) {
  const { rows } = await db.query(
    `SELECT * FROM notification_template_versions WHERE template_id = $1 AND version_number = $2`,
    [templateId, versionNumber]
  );
  const target = rows[0];
  if (!target) return null;

  await db.query(
    `UPDATE notification_templates SET current_published_version_id = $1, updated_at = NOW() WHERE id = $2`,
    [target.id, templateId]
  );
  return target;
}

export async function getTemplateWithVersions(templateId) {
  const { rows: templateRows } = await db.query(`SELECT * FROM notification_templates WHERE id = $1`, [templateId]);
  if (templateRows.length === 0) return null;
  const { rows: versionRows } = await db.query(
    `SELECT * FROM notification_template_versions WHERE template_id = $1 ORDER BY version_number DESC`,
    [templateId]
  );
  return { ...templateRows[0], versions: versionRows };
}

export async function listTemplates({ tenantId, organizationId }) {
  const { rows } = await db.query(
    `SELECT * FROM notification_templates
     WHERE COALESCE(tenant_id, -1) = COALESCE($1, -1) AND COALESCE(organization_id, -1) = COALESCE($2, -1)
     ORDER BY id DESC`,
    [tenantId ?? null, organizationId ?? null]
  );
  return rows;
}
