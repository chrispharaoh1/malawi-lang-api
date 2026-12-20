-- Prompt B8 (2026-12-20). Applied by hand to existing databases; docs/schema.sql already
-- contains these changes for new databases (npm run db:test:setup).
--
--   1. service_requests.deadline_shorter_than_turnaround (boolean): the client's requested
--      deadline is earlier than created_at + the turnaround's hours.
--   2. project_officers: the officers an admin made responsible for a project (many per
--      project). Staff without projects:view_all see only these projects and projects where a
--      task is assigned to them.
--   3. Permission projects:view_all, granted to super_admin, admin and moderator (moderators
--      keep seeing every project, as before).
--   4. Backfill project_officers from projects.assigned_officer_id and
--      service_requests.assigned_officer_id (staff users only), so officers keep the projects
--      they were responsible for.
--   5. Backfill service_requests.due_at where it is null: the project's deadline_at when set,
--      otherwise created_at + the turnaround's hours; and the flag for every request.
--
-- Additive only: no column is dropped or renamed. Safe to run twice.

BEGIN;

-- 1 -----------------------------------------------------------------------------------------
ALTER TABLE service_requests
  ADD COLUMN IF NOT EXISTS deadline_shorter_than_turnaround boolean NOT NULL DEFAULT false;

-- 2 -----------------------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS project_officers (
  project_id uuid NOT NULL,
  user_id uuid NOT NULL,
  assigned_by uuid,
  assigned_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, user_id)
);
CREATE INDEX IF NOT EXISTS ix_project_officers_user_id ON project_officers (user_id);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_project_officers_project_id') THEN
    ALTER TABLE project_officers ADD CONSTRAINT fk_project_officers_project_id
      FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_project_officers_user_id') THEN
    ALTER TABLE project_officers ADD CONSTRAINT fk_project_officers_user_id
      FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'fk_project_officers_assigned_by') THEN
    ALTER TABLE project_officers ADD CONSTRAINT fk_project_officers_assigned_by
      FOREIGN KEY (assigned_by) REFERENCES users (id) ON DELETE SET NULL;
  END IF;
END $$;

-- 3 -----------------------------------------------------------------------------------------
INSERT INTO permissions (code, module, action, description, is_sensitive)
VALUES ('projects:view_all', 'projects', 'view_all',
        'See every project and its requests, tasks, files, messages, quotes, invoices and payments. Without it, staff see only projects they are assigned to.',
        false)
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id, scope)
SELECT r.id, p.id, 'all'
  FROM roles r, permissions p
 WHERE r.slug IN ('super_admin', 'admin', 'moderator') AND p.code = 'projects:view_all'
ON CONFLICT (role_id, permission_id) DO NOTHING;

-- 4 -----------------------------------------------------------------------------------------
INSERT INTO project_officers (project_id, user_id, assigned_by, assigned_at)
SELECT DISTINCT ON (x.project_id, x.user_id) x.project_id, x.user_id, NULL::uuid, now()
  FROM (
    SELECT p.id AS project_id, p.assigned_officer_id AS user_id
      FROM projects p WHERE p.assigned_officer_id IS NOT NULL
    UNION
    SELECT sr.project_id, sr.assigned_officer_id
      FROM service_requests sr WHERE sr.assigned_officer_id IS NOT NULL
  ) x
  JOIN users u ON u.id = x.user_id AND u.user_type = 'staff'
ON CONFLICT (project_id, user_id) DO NOTHING;

-- 5 -----------------------------------------------------------------------------------------
UPDATE service_requests sr
   SET due_at = COALESCE(p.deadline_at, sr.created_at + make_interval(hours => t.hours)),
       updated_at = now()
  FROM projects p, service_requests s2
  LEFT JOIN turnaround_options t ON t.id = s2.turnaround_id
 WHERE s2.id = sr.id
   AND p.id = sr.project_id
   AND sr.due_at IS NULL
   AND (p.deadline_at IS NOT NULL OR t.hours IS NOT NULL);

UPDATE service_requests sr
   SET deadline_shorter_than_turnaround = x.shorter
  FROM (
    SELECT s.id,
           (p.deadline_at IS NOT NULL AND t.hours IS NOT NULL
             AND p.deadline_at < s.created_at + make_interval(hours => t.hours)) AS shorter
      FROM service_requests s
      JOIN projects p ON p.id = s.project_id
      LEFT JOIN turnaround_options t ON t.id = s.turnaround_id
  ) x
 WHERE x.id = sr.id
   AND sr.deadline_shorter_than_turnaround IS DISTINCT FROM x.shorter;

COMMIT;
