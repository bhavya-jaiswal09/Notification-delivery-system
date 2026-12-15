-- Published template versions are immutable: block UPDATEs that change content once PUBLISHED.
CREATE OR REPLACE FUNCTION prevent_published_template_version_mutation()
RETURNS TRIGGER AS $$
BEGIN
  IF OLD.status = 'PUBLISHED' AND (
    NEW.body_template IS DISTINCT FROM OLD.body_template OR
    NEW.subject_template IS DISTINCT FROM OLD.subject_template OR
    NEW.title_template IS DISTINCT FROM OLD.title_template OR
    NEW.variable_schema IS DISTINCT FROM OLD.variable_schema OR
    NEW.channel_metadata IS DISTINCT FROM OLD.channel_metadata
  ) THEN
    RAISE EXCEPTION 'Cannot mutate content of a PUBLISHED template version (id=%)', OLD.id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_prevent_published_template_version_mutation ON notification_template_versions;
CREATE TRIGGER trg_prevent_published_template_version_mutation
  BEFORE UPDATE ON notification_template_versions
  FOR EACH ROW EXECUTE FUNCTION prevent_published_template_version_mutation();

ALTER TABLE notification_deliveries
  ADD CONSTRAINT fk_notification_deliveries_template
  FOREIGN KEY (template_id) REFERENCES notification_templates(id);

ALTER TABLE notification_deliveries
  ADD CONSTRAINT fk_notification_deliveries_template_version
  FOREIGN KEY (template_version_id) REFERENCES notification_template_versions(id);

ALTER TABLE notification_requests
  ADD CONSTRAINT fk_notification_requests_aggregation_group
  FOREIGN KEY (aggregation_group_id) REFERENCES notification_aggregation_groups(id);

ALTER TABLE notification_requests
  ADD CONSTRAINT fk_notification_requests_digest_subscription
  FOREIGN KEY (digest_subscription_id) REFERENCES notification_digest_subscriptions(id);
