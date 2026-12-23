-- Prompt B11 (2026-12-23): admin reports. Applied by hand to existing databases; docs/schema.sql
-- already contains these changes for new databases (npm run db:test:setup).
--
--   1. Permission reports:view is for the admin and super_admin roles only. docs/schema.sql
--      also granted it to moderator (team), officer (team) and linguist (own); those three
--      grants are removed. Custom roles are left as they are (an admin decides).
--   2. Indexes for the date ranges the reports filter on (every report aggregates in SQL over
--      one of these columns).
--
-- No table or column is added, dropped or renamed. Safe to run twice.

BEGIN;

-- 1 -----------------------------------------------------------------------------------------
INSERT INTO permissions (code, module, action, description, is_sensitive)
VALUES ('reports:view', 'reports', 'view', NULL, false)
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id, scope)
SELECT r.id, p.id, 'all'
  FROM roles r, permissions p
 WHERE r.slug IN ('super_admin', 'admin') AND p.code = 'reports:view'
ON CONFLICT DO NOTHING;

DELETE FROM role_permissions rp
 USING roles r, permissions p
 WHERE rp.role_id = r.id
   AND rp.permission_id = p.id
   AND p.code = 'reports:view'
   AND r.slug IN ('moderator', 'officer', 'linguist');

-- 2 -----------------------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS ix_service_requests_created_at ON service_requests (created_at);
CREATE INDEX IF NOT EXISTS ix_projects_submitted_at ON projects (submitted_at);
CREATE INDEX IF NOT EXISTS ix_tasks_approved_at ON tasks (approved_at);
CREATE INDEX IF NOT EXISTS ix_deliverables_delivered_at ON deliverables (delivered_at);
CREATE INDEX IF NOT EXISTS ix_quality_reviews_reviewed_at ON quality_reviews (reviewed_at);
CREATE INDEX IF NOT EXISTS ix_revision_requests_created_at ON revision_requests (created_at);
CREATE INDEX IF NOT EXISTS ix_invoices_issued_at ON invoices (issued_at);
CREATE INDEX IF NOT EXISTS ix_payments_initiated_at ON payments (initiated_at);
CREATE INDEX IF NOT EXISTS ix_payments_confirmed_at ON payments (confirmed_at);
CREATE INDEX IF NOT EXISTS ix_users_user_type_created_at ON users (user_type, created_at);
CREATE INDEX IF NOT EXISTS ix_enquiries_created_at ON enquiries (created_at);
CREATE INDEX IF NOT EXISTS ix_support_tickets_created_at ON support_tickets (created_at);
CREATE INDEX IF NOT EXISTS ix_support_tickets_resolved_at ON support_tickets (resolved_at);
CREATE INDEX IF NOT EXISTS ix_notification_deliveries_created_at ON notification_deliveries (created_at);
CREATE INDEX IF NOT EXISTS ix_webhook_events_created_at ON webhook_events (created_at);
CREATE INDEX IF NOT EXISTS ix_files_created_at ON files (created_at);
CREATE INDEX IF NOT EXISTS ix_files_scan_status ON files (scan_status);

COMMIT;
