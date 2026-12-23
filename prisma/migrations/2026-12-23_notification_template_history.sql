-- Prompt B10 (2026-12-23). Applied by hand to existing databases; docs/schema.sql already
-- contains this table for new databases (npm run db:test:setup).
--
--   notification_template_history: one row per change of a notification template made
--   through the API (create, edit, reset) or by the template seeder (seed), plus an
--   "original" row holding the text from before the first such change. Read by
--   GET /admin/notification-templates/{id}/versions; also tells the seeder which templates
--   staff edited, so running the seed again never overwrites them.
--
-- Additive only: no existing column is changed. Safe to run twice.

BEGIN;

CREATE TABLE IF NOT EXISTS notification_template_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  template_id uuid NOT NULL,
  version integer NOT NULL,
  action varchar(10) NOT NULL,
  CONSTRAINT ck_notification_template_history_action CHECK (action IN ('original', 'create', 'edit', 'reset', 'seed')),
  subject varchar(200),
  body text NOT NULL,
  is_active boolean NOT NULL,
  changed_fields jsonb NOT NULL DEFAULT '[]'::jsonb,
  changed_by uuid,
  changed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_notification_template_history_template_id
  ON notification_template_history (template_id, changed_at);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_notification_template_history_template_id') THEN
    ALTER TABLE notification_template_history ADD CONSTRAINT fk_notification_template_history_template_id
      FOREIGN KEY (template_id) REFERENCES notification_templates (id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_notification_template_history_changed_by') THEN
    ALTER TABLE notification_template_history ADD CONSTRAINT fk_notification_template_history_changed_by
      FOREIGN KEY (changed_by) REFERENCES users (id) ON DELETE SET NULL;
  END IF;
END $$;

COMMIT;
