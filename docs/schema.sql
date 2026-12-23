-- ============================================================================
-- Malawian Language and Media Services Platform: PostgreSQL schema
-- Version 1.0 | PostgreSQL 14 or newer | Generated from the schema definition
-- Run order: extensions, sequences and functions, tables, indexes, foreign keys, triggers, seed data
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS citext;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Human-readable reference numbers (PRJ-0042, REQ-0188 and so on)
CREATE SEQUENCE seq_project START 1;
CREATE SEQUENCE seq_request START 1;
CREATE SEQUENCE seq_task START 1;
CREATE SEQUENCE seq_quote START 1;
CREATE SEQUENCE seq_invoice START 1;
CREATE SEQUENCE seq_payment START 1;
CREATE SEQUENCE seq_payout START 1;
CREATE SEQUENCE seq_ticket START 1;

CREATE FUNCTION make_ref(prefix text, n bigint) RETURNS text AS $$
  SELECT prefix || '-' || CASE WHEN length(n::text) >= 4 THEN n::text ELSE lpad(n::text, 4, '0') END
$$ LANGUAGE sql IMMUTABLE;

CREATE FUNCTION set_updated_at() RETURNS trigger AS $$
BEGIN NEW.updated_at = now(); RETURN NEW; END;
$$ LANGUAGE plpgsql;

CREATE FUNCTION block_change() RETURNS trigger AS $$
BEGIN RAISE EXCEPTION 'Rows in % are append-only', TG_TABLE_NAME; END;
$$ LANGUAGE plpgsql;

-- ---------------------------------------------------------------------------
-- IDENTITY AND ACCESS
-- ---------------------------------------------------------------------------
-- Every person who can sign in: clients, staff and linguists. Roles are held in user_roles, not here.
CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email citext UNIQUE,
  phone varchar(20) UNIQUE,
  password_hash text,
  full_name varchar(150) NOT NULL,
  display_name varchar(80),
  avatar_file_id uuid,
  user_type varchar(10) NOT NULL,
  CONSTRAINT ck_users_user_type CHECK (user_type IN ('client', 'staff', 'linguist')),
  status varchar(10) NOT NULL DEFAULT 'active',
  CONSTRAINT ck_users_status CHECK (status IN ('active', 'invited', 'suspended', 'deleted')),
  language varchar(5) NOT NULL DEFAULT 'en',
  timezone varchar(40) NOT NULL DEFAULT 'Africa/Blantyre',
  email_verified_at timestamptz,
  phone_verified_at timestamptz,
  two_factor_enabled boolean NOT NULL DEFAULT false,
  two_factor_secret_enc text,
  google_sub varchar(64) UNIQUE,
  marketing_opt_in boolean NOT NULL DEFAULT false,
  last_login_at timestamptz,
  failed_login_count integer NOT NULL DEFAULT 0,
  locked_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  CONSTRAINT ck_users_rule1 CHECK (email IS NOT NULL OR phone IS NOT NULL)
);

-- Named sets of permissions. Created and edited in the admin interface, never hard-coded.
CREATE TABLE roles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name varchar(60) NOT NULL UNIQUE,
  slug varchar(60) NOT NULL UNIQUE,
  description text,
  is_system boolean NOT NULL DEFAULT false,
  applies_to varchar(10) NOT NULL DEFAULT 'staff',
  CONSTRAINT ck_roles_applies_to CHECK (applies_to IN ('staff', 'linguist', 'client')),
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Catalogue of everything that can be allowed, written as module and action. Added by developers with each feature.
CREATE TABLE permissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code varchar(80) NOT NULL UNIQUE,
  module varchar(40) NOT NULL,
  action varchar(40) NOT NULL,
  description text,
  is_sensitive boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_permissions_module_action UNIQUE (module, action)
);

-- Which permissions each role holds and how far they reach.
CREATE TABLE role_permissions (
  role_id uuid NOT NULL,
  permission_id uuid NOT NULL,
  scope varchar(10) NOT NULL DEFAULT 'all',
  CONSTRAINT ck_role_permissions_scope CHECK (scope IN ('all', 'team', 'own', 'org')),
  PRIMARY KEY (role_id, permission_id)
);

-- Assigns one or more roles to each user.
CREATE TABLE user_roles (
  user_id uuid NOT NULL,
  role_id uuid NOT NULL,
  assigned_by uuid,
  assigned_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  PRIMARY KEY (user_id, role_id)
);

-- Companies, schools, NGOs and other groups that place orders together.
CREATE TABLE organisations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name varchar(200) NOT NULL,
  org_type varchar(12) NOT NULL DEFAULT 'company',
  CONSTRAINT ck_organisations_org_type CHECK (org_type IN ('company', 'school', 'ngo', 'university', 'media', 'government', 'other')),
  registration_no varchar(60),
  tax_no varchar(60),
  billing_email citext,
  billing_phone varchar(20),
  billing_address text,
  country varchar(2) NOT NULL DEFAULT 'MW',
  default_currency varchar(3) NOT NULL DEFAULT 'MWK',
  CONSTRAINT ck_organisations_default_currency CHECK (default_currency IN ('MWK', 'USD', 'EUR', 'GBP')),
  payment_terms_days integer NOT NULL DEFAULT 0,
  credit_limit numeric(14,2) NOT NULL DEFAULT 0,
  status varchar(10) NOT NULL DEFAULT 'active',
  CONSTRAINT ck_organisations_status CHECK (status IN ('active', 'pending', 'suspended')),
  owner_user_id uuid,
  account_manager_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

-- Links users to organisations with a limited role inside that organisation.
CREATE TABLE organisation_members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL,
  user_id uuid NOT NULL,
  org_role varchar(10) NOT NULL DEFAULT 'member',
  CONSTRAINT ck_organisation_members_org_role CHECK (org_role IN ('owner', 'manager', 'billing', 'member')),
  status varchar(10) NOT NULL DEFAULT 'active',
  CONSTRAINT ck_organisation_members_status CHECK (status IN ('active', 'invited', 'removed')),
  invited_by uuid,
  invited_at timestamptz,
  joined_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_organisation_members_organisation_id_user_id UNIQUE (organisation_id, user_id)
);

-- Active sign-ins so that users can see and end sessions on other devices.
CREATE TABLE user_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  refresh_token_hash text NOT NULL UNIQUE,
  ip_address inet,
  user_agent text,
  device_label varchar(100),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  last_seen_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Single-use tokens for email verification, password reset and invitations.
CREATE TABLE auth_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  token_type varchar(16) NOT NULL,
  CONSTRAINT ck_auth_tokens_token_type CHECK (token_type IN ('verify_email', 'verify_phone', 'reset_password', 'invite', 'magic_link')),
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Keys for organisations that submit work through the API (Phase 4).
CREATE TABLE api_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid NOT NULL,
  name varchar(80) NOT NULL,
  key_prefix varchar(12) NOT NULL,
  key_hash text NOT NULL UNIQUE,
  scopes jsonb NOT NULL DEFAULT '[]'::jsonb,
  last_used_at timestamptz,
  expires_at timestamptz,
  revoked_at timestamptz,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Sign-in attempts used for lockout and abuse detection.
CREATE TABLE login_attempts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  identifier varchar(190) NOT NULL,
  user_id uuid,
  ip_address inet,
  succeeded boolean NOT NULL,
  failure_reason varchar(60),
  attempted_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- CATALOGUE AND PRICING
-- ---------------------------------------------------------------------------
-- The services offered. New services can be added without code changes.
CREATE TABLE services (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code varchar(30) NOT NULL UNIQUE,
  name varchar(80) NOT NULL,
  description text,
  unit varchar(16) NOT NULL,
  CONSTRAINT ck_services_unit CHECK (unit IN ('audio_minute', 'word', 'video_minute', 'finished_minute', 'line', 'project')),
  options_schema jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_active boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Languages supported as source, target or spoken language.
CREATE TABLE languages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code varchar(8) NOT NULL UNIQUE,
  name varchar(60) NOT NULL,
  native_name varchar(60),
  is_active boolean NOT NULL DEFAULT true,
  text_direction varchar(3) NOT NULL DEFAULT 'ltr',
  CONSTRAINT ck_languages_text_direction CHECK (text_direction IN ('ltr', 'rtl')),
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Which language pairs each service supports.
CREATE TABLE service_languages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  service_id uuid NOT NULL,
  source_language_id uuid NOT NULL,
  target_language_id uuid,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_service_languages_service_id_source_language_id_t_c0ff8b37 UNIQUE (service_id, source_language_id, target_language_id)
);

-- Delivery speed choices and their price effect.
CREATE TABLE turnaround_options (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  service_id uuid,
  code varchar(20) NOT NULL,
  name varchar(60) NOT NULL,
  hours integer NOT NULL,
  price_multiplier numeric(5,3) NOT NULL DEFAULT 1,
  is_default boolean NOT NULL DEFAULT false,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_turnaround_options_service_id_code UNIQUE (service_id, code)
);

-- Base rate for a service and language pair. Old rows are kept so past quotes remain explainable.
CREATE TABLE price_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  service_id uuid NOT NULL,
  source_language_id uuid,
  target_language_id uuid,
  currency varchar(3) NOT NULL,
  CONSTRAINT ck_price_rules_currency CHECK (currency IN ('MWK', 'USD', 'EUR', 'GBP')),
  unit_price numeric(14,4) NOT NULL,
  min_charge numeric(14,2) NOT NULL DEFAULT 0,
  effective_from date NOT NULL DEFAULT current_date,
  effective_to date,
  is_active boolean NOT NULL DEFAULT true,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Surcharges and discounts such as rush, difficult audio, extra speakers and usage licences.
CREATE TABLE price_modifiers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code varchar(40) NOT NULL UNIQUE,
  name varchar(100) NOT NULL,
  service_id uuid,
  modifier_type varchar(16) NOT NULL,
  CONSTRAINT ck_price_modifiers_modifier_type CHECK (modifier_type IN ('percent', 'fixed_per_unit', 'fixed')),
  value numeric(12,4) NOT NULL,
  condition jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Exchange rates maintained by an administrator.
CREATE TABLE exchange_rates (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  base_currency varchar(3) NOT NULL,
  quote_currency varchar(3) NOT NULL,
  rate numeric(14,6) NOT NULL,
  effective_from timestamptz NOT NULL DEFAULT now(),
  set_by uuid
);

-- Tax rates such as VAT, applied to invoices.
CREATE TABLE tax_rates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name varchar(60) NOT NULL,
  rate_percent numeric(5,2) NOT NULL,
  is_default boolean NOT NULL DEFAULT false,
  effective_from date NOT NULL DEFAULT current_date,
  effective_to date,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Discount codes.
CREATE TABLE promo_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code varchar(30) NOT NULL UNIQUE,
  description text,
  discount_type varchar(10) NOT NULL,
  CONSTRAINT ck_promo_codes_discount_type CHECK (discount_type IN ('percent', 'fixed')),
  discount_value numeric(12,2) NOT NULL,
  currency varchar(3),
  min_order numeric(14,2) NOT NULL DEFAULT 0,
  max_uses integer,
  used_count integer NOT NULL DEFAULT 0,
  valid_from timestamptz,
  valid_to timestamptz,
  applies_to jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Bundles of credit or units sold at a discount.
CREATE TABLE prepaid_bundles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name varchar(100) NOT NULL,
  service_id uuid,
  units numeric(12,2),
  price numeric(14,2) NOT NULL,
  currency varchar(3) NOT NULL,
  validity_days integer,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- PROJECTS, FILES AND WORK
-- ---------------------------------------------------------------------------
-- A client order. One project can hold several files and several services.
CREATE TABLE projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference varchar(20) NOT NULL DEFAULT make_ref('PRJ', nextval('seq_project')) UNIQUE,
  organisation_id uuid,
  client_user_id uuid NOT NULL,
  title varchar(200) NOT NULL,
  description text,
  purpose varchar(20),
  CONSTRAINT ck_projects_purpose CHECK (purpose IN ('education', 'media', 'research', 'app', 'business', 'other')),
  status varchar(20) NOT NULL DEFAULT 'draft',
  CONSTRAINT ck_projects_status CHECK (status IN ('draft', 'submitted', 'under_review', 'quote_sent', 'awaiting_payment', 'queued', 'in_progress', 'quality_review', 'delivered', 'completed', 'on_hold', 'cancelled', 'refunded')),
  deadline_at timestamptz,
  is_confidential boolean NOT NULL DEFAULT false,
  contact_preference varchar(10) NOT NULL DEFAULT 'email',
  CONSTRAINT ck_projects_contact_preference CHECK (contact_preference IN ('email', 'sms', 'whatsapp', 'phone')),
  source varchar(10) NOT NULL DEFAULT 'web',
  CONSTRAINT ck_projects_source CHECK (source IN ('web', 'whatsapp', 'manual', 'api')),
  currency varchar(3) NOT NULL DEFAULT 'MWK',
  total_amount numeric(14,2) NOT NULL DEFAULT 0,
  assigned_officer_id uuid,
  submitted_at timestamptz,
  completed_at timestamptz,
  cancelled_at timestamptz,
  cancel_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

-- Metadata for every stored file. The file itself lives in object storage.
CREATE TABLE files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid,
  uploaded_by uuid,
  kind varchar(12) NOT NULL DEFAULT 'source',
  CONSTRAINT ck_files_kind CHECK (kind IN ('source', 'deliverable', 'reference', 'proof', 'attachment', 'asset', 'recording')),
  original_name varchar(255) NOT NULL,
  storage_key text NOT NULL UNIQUE,
  mime_type varchar(100) NOT NULL,
  size_bytes bigint NOT NULL,
  duration_seconds numeric(10,2),
  sample_rate_hz integer,
  channels smallint,
  checksum_sha256 varchar(64) NOT NULL,
  upload_status varchar(10) NOT NULL DEFAULT 'uploading',
  CONSTRAINT ck_files_upload_status CHECK (upload_status IN ('uploading', 'complete', 'failed')),
  scan_status varchar(10) NOT NULL DEFAULT 'pending',
  CONSTRAINT ck_files_scan_status CHECK (scan_status IN ('pending', 'clean', 'infected', 'failed')),
  quality_flags jsonb NOT NULL DEFAULT '{}'::jsonb,
  delete_after timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

-- One service applied to one file or script within a project, for example transcription of Lecture_01.mp3.
CREATE TABLE service_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference varchar(20) NOT NULL DEFAULT make_ref('REQ', nextval('seq_request')) UNIQUE,
  project_id uuid NOT NULL,
  service_id uuid NOT NULL,
  file_id uuid,
  source_language_id uuid,
  target_language_id uuid,
  options jsonb NOT NULL DEFAULT '{}'::jsonb,
  turnaround_id uuid,
  status varchar(20) NOT NULL DEFAULT 'submitted',
  CONSTRAINT ck_service_requests_status CHECK (status IN ('submitted', 'under_review', 'quote_sent', 'awaiting_payment', 'queued', 'in_progress', 'quality_review', 'delivered', 'revision_requested', 'completed', 'on_hold', 'cancelled')),
  priority varchar(8) NOT NULL DEFAULT 'normal',
  CONSTRAINT ck_service_requests_priority CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  difficulty varchar(10) NOT NULL DEFAULT 'normal',
  CONSTRAINT ck_service_requests_difficulty CHECK (difficulty IN ('normal', 'difficult')),
  quantity numeric(12,3) NOT NULL DEFAULT 0,
  unit varchar(16) NOT NULL,
  unit_price numeric(14,4) NOT NULL DEFAULT 0,
  line_total numeric(14,2) NOT NULL DEFAULT 0,
  currency varchar(3) NOT NULL DEFAULT 'MWK',
  due_at timestamptz,
  assigned_officer_id uuid,
  client_notes text,
  estimated_by_system boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- The client's requested deadline is earlier than created_at + the turnaround (Prompt B8).
  deadline_shorter_than_turnaround boolean NOT NULL DEFAULT false
);

-- Officers an admin made responsible for a project (many per project). Staff without
-- projects:view_all see only these projects and projects where a task is assigned to them
-- (Prompt B8).
CREATE TABLE project_officers (
  project_id uuid NOT NULL,
  user_id uuid NOT NULL,
  assigned_by uuid,
  assigned_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, user_id)
);

-- One row per status change, for any entity with a lifecycle (project, request, task, ticket, quote, invoice, payment).
CREATE TABLE status_history (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entity_type varchar(20) NOT NULL,
  CONSTRAINT ck_status_history_entity_type CHECK (entity_type IN ('project', 'service_request', 'task', 'deliverable', 'quote', 'invoice', 'payment', 'ticket')),
  entity_id uuid NOT NULL,
  from_status varchar(24),
  to_status varchar(24) NOT NULL,
  changed_by uuid,
  reason text,
  changed_at timestamptz NOT NULL DEFAULT now()
);

-- A unit of work for one person, such as transcribe, proofread, record or review.
CREATE TABLE tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference varchar(20) NOT NULL DEFAULT make_ref('TSK', nextval('seq_task')) UNIQUE,
  service_request_id uuid NOT NULL,
  task_type varchar(20) NOT NULL,
  CONSTRAINT ck_tasks_task_type CHECK (task_type IN ('intake_check', 'transcribe', 'translate', 'proofread', 'subtitle_timing', 'script_check', 'record', 'edit_audio', 'qa_review', 'deliver')),
  sequence integer NOT NULL DEFAULT 1,
  assignee_id uuid,
  status varchar(12) NOT NULL DEFAULT 'queued',
  CONSTRAINT ck_tasks_status CHECK (status IN ('queued', 'in_progress', 'submitted', 'returned', 'approved', 'cancelled')),
  due_at timestamptz,
  instructions text,
  pay_unit varchar(16),
  pay_rate numeric(14,4),
  pay_amount numeric(14,2),
  currency varchar(3) NOT NULL DEFAULT 'MWK',
  assigned_at timestamptz,
  started_at timestamptz,
  submitted_at timestamptz,
  approved_at timestamptz,
  time_spent_seconds integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Versioned results that the client downloads or reviews.
CREATE TABLE deliverables (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  service_request_id uuid NOT NULL,
  file_id uuid NOT NULL,
  version integer NOT NULL DEFAULT 1,
  format varchar(10) NOT NULL,
  status varchar(16) NOT NULL DEFAULT 'draft',
  CONSTRAINT ck_deliverables_status CHECK (status IN ('draft', 'pending_review', 'approved', 'delivered', 'superseded')),
  qa_score smallint,
  notes text,
  delivered_at timestamptz,
  client_approved_at timestamptz,
  auto_complete_at timestamptz,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_deliverables_service_request_id_version_format UNIQUE (service_request_id, version, format)
);

-- Corrections requested by a client after delivery.
CREATE TABLE revision_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  deliverable_id uuid NOT NULL,
  requested_by uuid NOT NULL,
  reason_type varchar(10) NOT NULL DEFAULT 'error',
  CONSTRAINT ck_revision_requests_reason_type CHECK (reason_type IN ('error', 'change', 'other')),
  is_billable boolean NOT NULL DEFAULT false,
  status varchar(12) NOT NULL DEFAULT 'open',
  CONSTRAINT ck_revision_requests_status CHECK (status IN ('open', 'in_progress', 'resolved', 'rejected')),
  summary text,
  resolved_at timestamptz,
  resolved_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Individual comments pinned to a timestamp, segment, line or page.
CREATE TABLE revision_comments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  revision_request_id uuid NOT NULL,
  author_id uuid NOT NULL,
  anchor_type varchar(10) NOT NULL DEFAULT 'general',
  CONSTRAINT ck_revision_comments_anchor_type CHECK (anchor_type IN ('timestamp', 'segment', 'cue', 'line', 'page', 'general')),
  anchor_ms bigint,
  anchor_ref uuid,
  comment text NOT NULL,
  is_resolved boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- PRODUCTION: TRANSCRIPTS, SUBTITLES, TRANSLATION AND VOICE
-- ---------------------------------------------------------------------------
-- A transcript of one audio or video file. Versions are kept.
CREATE TABLE transcripts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  service_request_id uuid NOT NULL,
  file_id uuid NOT NULL,
  language_id uuid NOT NULL,
  style varchar(10) NOT NULL DEFAULT 'clean',
  CONSTRAINT ck_transcripts_style CHECK (style IN ('clean', 'verbatim')),
  version integer NOT NULL DEFAULT 1,
  status varchar(12) NOT NULL DEFAULT 'draft',
  CONSTRAINT ck_transcripts_status CHECK (status IN ('draft', 'in_review', 'final', 'superseded')),
  origin varchar(8) NOT NULL DEFAULT 'human',
  CONSTRAINT ck_transcripts_origin CHECK (origin IN ('human', 'ai', 'hybrid')),
  word_count integer NOT NULL DEFAULT 0,
  average_confidence numeric(5,4),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_transcripts_service_request_id_file_id_version UNIQUE (service_request_id, file_id, version)
);

-- Speakers identified in a transcript.
CREATE TABLE transcript_speakers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transcript_id uuid NOT NULL,
  label varchar(40) NOT NULL,
  name varchar(100),
  gender varchar(10),
  age_range varchar(12),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Timed paragraphs of a transcript.
CREATE TABLE transcript_segments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  transcript_id uuid NOT NULL,
  speaker_id uuid,
  seq integer NOT NULL,
  start_ms bigint NOT NULL,
  end_ms bigint NOT NULL,
  text text NOT NULL,
  ai_text text,
  confidence numeric(5,4),
  is_unclear boolean NOT NULL DEFAULT false,
  edited_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_transcript_segments_transcript_id_seq UNIQUE (transcript_id, seq)
);

-- A set of subtitles or captions for a video in one language.
CREATE TABLE subtitle_tracks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  service_request_id uuid NOT NULL,
  language_id uuid NOT NULL,
  track_type varchar(10) NOT NULL DEFAULT 'subtitles',
  CONSTRAINT ck_subtitle_tracks_track_type CHECK (track_type IN ('subtitles', 'captions')),
  format varchar(10) NOT NULL DEFAULT 'srt',
  CONSTRAINT ck_subtitle_tracks_format CHECK (format IN ('srt', 'vtt', 'burned_in')),
  version integer NOT NULL DEFAULT 1,
  status varchar(12) NOT NULL DEFAULT 'draft',
  CONSTRAINT ck_subtitle_tracks_status CHECK (status IN ('draft', 'in_review', 'final', 'superseded')),
  frame_rate numeric(6,3),
  style_config jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_subtitle_tracks_service_request_id_language_id_ve_e2c47930 UNIQUE (service_request_id, language_id, version, track_type)
);

-- Individual timed subtitle lines.
CREATE TABLE subtitle_cues (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  track_id uuid NOT NULL,
  seq integer NOT NULL,
  start_ms bigint NOT NULL,
  end_ms bigint NOT NULL,
  text text NOT NULL,
  char_count smallint NOT NULL,
  reading_speed_cps numeric(5,2),
  warnings jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_subtitle_cues_track_id_seq UNIQUE (track_id, seq)
);

-- Source and target text broken into segments for translation.
CREATE TABLE translation_units (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  service_request_id uuid NOT NULL,
  source_language_id uuid NOT NULL,
  target_language_id uuid NOT NULL,
  seq integer NOT NULL,
  source_text text NOT NULL,
  target_text text,
  status varchar(10) NOT NULL DEFAULT 'todo',
  CONSTRAINT ck_translation_units_status CHECK (status IN ('todo', 'editing', 'confirmed', 'reviewed')),
  tm_match_percent smallint,
  locked boolean NOT NULL DEFAULT false,
  edited_by uuid,
  reviewed_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_translation_units_service_request_id_seq UNIQUE (service_request_id, seq)
);

-- Lines of a voice-over script and the recording for each.
CREATE TABLE voice_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  service_request_id uuid NOT NULL,
  line_no integer NOT NULL,
  script_text text NOT NULL,
  pronunciation_note text,
  voice_artist_id uuid,
  recording_file_id uuid,
  duration_ms integer,
  status varchar(10) NOT NULL DEFAULT 'queued',
  CONSTRAINT ck_voice_lines_status CHECK (status IN ('queued', 'recorded', 'in_review', 'revision', 'approved')),
  revision_note text,
  audio_checks jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_voice_lines_service_request_id_line_no UNIQUE (service_request_id, line_no)
);

-- ---------------------------------------------------------------------------
-- QUALITY REVIEW, GLOSSARIES AND TRANSLATION MEMORY
-- ---------------------------------------------------------------------------
-- A moderator's check of finished work.
CREATE TABLE quality_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id uuid NOT NULL,
  deliverable_id uuid,
  reviewer_id uuid NOT NULL,
  accuracy_score smallint,
  decision varchar(10) NOT NULL,
  CONSTRAINT ck_quality_reviews_decision CHECK (decision IN ('approved', 'returned', 'reassigned')),
  comments text,
  -- Submission round the decision was made on, and the reviewer's line comments (Prompt B6).
  round smallint,
  CONSTRAINT ck_quality_reviews_round CHECK (round IS NULL OR round >= 0),
  line_comments jsonb NOT NULL DEFAULT '[]',
  reviewed_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Checklist items per service, edited by administrators.
CREATE TABLE review_checklist_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  service_id uuid NOT NULL,
  label varchar(150) NOT NULL,
  sort_order integer NOT NULL DEFAULT 0,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Answers to the checklist for each review.
CREATE TABLE review_checklist_results (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  review_id uuid NOT NULL,
  template_id uuid NOT NULL,
  passed boolean NOT NULL,
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_review_checklist_results_review_id_template_id UNIQUE (review_id, template_id)
);

-- Rules for how work must be written or recorded.
CREATE TABLE style_guides (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scope varchar(12) NOT NULL DEFAULT 'global',
  CONSTRAINT ck_style_guides_scope CHECK (scope IN ('global', 'service', 'organisation')),
  organisation_id uuid,
  service_id uuid,
  title varchar(150) NOT NULL,
  content text NOT NULL,
  version integer NOT NULL DEFAULT 1,
  is_active boolean NOT NULL DEFAULT true,
  updated_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Lists of approved terms, global or per client.
CREATE TABLE glossaries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid,
  name varchar(120) NOT NULL,
  source_language_id uuid NOT NULL,
  target_language_id uuid,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Individual approved terms.
CREATE TABLE glossary_terms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  glossary_id uuid NOT NULL,
  source_term varchar(200) NOT NULL,
  target_term varchar(200),
  note text,
  do_not_translate boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_glossary_terms_glossary_id_source_term UNIQUE (glossary_id, source_term)
);

-- Previously approved translated segments, reused to save time and keep wording consistent.
CREATE TABLE translation_memory (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid,
  source_language_id uuid NOT NULL,
  target_language_id uuid NOT NULL,
  source_text text NOT NULL,
  target_text text NOT NULL,
  source_hash varchar(64) NOT NULL,
  origin_unit_id uuid,
  quality varchar(10) NOT NULL DEFAULT 'unverified',
  CONSTRAINT ck_translation_memory_quality CHECK (quality IN ('approved', 'unverified')),
  use_count integer NOT NULL DEFAULT 0,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- LINGUISTS AND VOICE ARTISTS
-- ---------------------------------------------------------------------------
-- Extra details for users who do the work.
CREATE TABLE linguist_profiles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL UNIQUE,
  bio text,
  availability varchar(10) NOT NULL DEFAULT 'available',
  CONSTRAINT ck_linguist_profiles_availability CHECK (availability IN ('available', 'busy', 'away')),
  tier varchar(10) NOT NULL DEFAULT 'standard',
  CONSTRAINT ck_linguist_profiles_tier CHECK (tier IN ('trainee', 'standard', 'senior', 'reviewer')),
  quality_score numeric(3,2) NOT NULL DEFAULT 0,
  on_time_rate numeric(5,2) NOT NULL DEFAULT 0,
  tasks_completed integer NOT NULL DEFAULT 0,
  nda_signed_at timestamptz,
  contract_ref varchar(60),
  joined_at date NOT NULL DEFAULT current_date,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Services and languages each linguist can handle.
CREATE TABLE linguist_skills (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  linguist_id uuid NOT NULL,
  service_id uuid NOT NULL,
  language_id uuid NOT NULL,
  level varchar(10) NOT NULL DEFAULT 'standard',
  CONSTRAINT ck_linguist_skills_level CHECK (level IN ('trainee', 'standard', 'senior', 'reviewer')),
  rate_override numeric(14,4),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_linguist_skills_linguist_id_service_id_language_id UNIQUE (linguist_id, service_id, language_id)
);

-- Voice artists listed in the public voice library.
CREATE TABLE voice_artists (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid,
  display_name varchar(100) NOT NULL,
  gender varchar(10),
  age_range varchar(12),
  accent varchar(60),
  languages jsonb NOT NULL DEFAULT '[]'::jsonb,
  tone_tags text[] NOT NULL DEFAULT '{}',
  bio text,
  photo_file_id uuid,
  is_public boolean NOT NULL DEFAULT false,
  public_consent_at timestamptz,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

-- Audio demos for each voice artist.
CREATE TABLE voice_samples (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  voice_artist_id uuid NOT NULL,
  file_id uuid NOT NULL,
  title varchar(120) NOT NULL,
  language_id uuid,
  tone varchar(40),
  use_case varchar(40),
  duration_seconds numeric(6,2),
  is_public boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Where linguists are paid. Account details are encrypted.
CREATE TABLE payout_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  method varchar(14) NOT NULL,
  CONSTRAINT ck_payout_accounts_method CHECK (method IN ('airtel_money', 'tnm_mpamba', 'bank', 'paypal', 'wise')),
  account_name varchar(150) NOT NULL,
  account_ref_enc text NOT NULL,
  bank_name varchar(100),
  is_default boolean NOT NULL DEFAULT false,
  verified_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

-- ---------------------------------------------------------------------------
-- BILLING, WALLETS AND PAYOUTS
-- ---------------------------------------------------------------------------
-- Price proposals sent to clients. Each revision creates a new version.
CREATE TABLE quotes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference varchar(20) NOT NULL DEFAULT make_ref('QUO', nextval('seq_quote')) UNIQUE,
  project_id uuid NOT NULL,
  version integer NOT NULL DEFAULT 1,
  status varchar(12) NOT NULL DEFAULT 'draft',
  CONSTRAINT ck_quotes_status CHECK (status IN ('draft', 'sent', 'accepted', 'declined', 'expired', 'superseded')),
  currency varchar(3) NOT NULL,
  subtotal numeric(14,2) NOT NULL DEFAULT 0,
  discount_total numeric(14,2) NOT NULL DEFAULT 0,
  tax_total numeric(14,2) NOT NULL DEFAULT 0,
  total numeric(14,2) NOT NULL DEFAULT 0,
  valid_until date,
  prepared_by uuid,
  sent_at timestamptz,
  accepted_at timestamptz,
  accepted_by uuid,
  terms_version varchar(20),
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_quotes_project_id_version UNIQUE (project_id, version)
);

-- Lines of a quote.
CREATE TABLE quote_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  quote_id uuid NOT NULL,
  service_request_id uuid,
  description varchar(255) NOT NULL,
  quantity numeric(12,3) NOT NULL,
  unit varchar(16) NOT NULL,
  unit_price numeric(14,4) NOT NULL,
  modifiers jsonb NOT NULL DEFAULT '[]'::jsonb,
  line_total numeric(14,2) NOT NULL,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Legal payment requests. Totals are snapshots and never recalculated after issue.
CREATE TABLE invoices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference varchar(20) NOT NULL DEFAULT make_ref('INV', nextval('seq_invoice')) UNIQUE,
  project_id uuid NOT NULL,
  quote_id uuid,
  organisation_id uuid,
  client_user_id uuid NOT NULL,
  status varchar(16) NOT NULL DEFAULT 'draft',
  CONSTRAINT ck_invoices_status CHECK (status IN ('draft', 'issued', 'partially_paid', 'paid', 'overdue', 'void')),
  currency varchar(3) NOT NULL,
  subtotal numeric(14,2) NOT NULL,
  discount_total numeric(14,2) NOT NULL DEFAULT 0,
  tax_total numeric(14,2) NOT NULL DEFAULT 0,
  total numeric(14,2) NOT NULL,
  amount_paid numeric(14,2) NOT NULL DEFAULT 0,
  promo_code_id uuid,
  billing_snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  issued_at timestamptz,
  due_at date,
  paid_at timestamptz,
  pdf_file_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ck_invoices_rule1 CHECK (amount_paid >= 0),
  CONSTRAINT ck_invoices_rule2 CHECK (total >= 0)
);

-- Lines of an invoice.
CREATE TABLE invoice_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id uuid NOT NULL,
  service_request_id uuid,
  description varchar(255) NOT NULL,
  quantity numeric(12,3) NOT NULL,
  unit_price numeric(14,4) NOT NULL,
  line_total numeric(14,2) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Every attempt to pay an invoice, successful or not.
CREATE TABLE payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference varchar(20) NOT NULL DEFAULT make_ref('PAY', nextval('seq_payment')) UNIQUE,
  invoice_id uuid NOT NULL,
  client_user_id uuid NOT NULL,
  method varchar(14) NOT NULL,
  CONSTRAINT ck_payments_method CHECK (method IN ('airtel_money', 'tnm_mpamba', 'card', 'bank_transfer', 'paypal', 'wallet', 'cash')),
  provider varchar(40),
  provider_reference varchar(120) UNIQUE,
  idempotency_key varchar(80) NOT NULL UNIQUE,
  amount numeric(14,2) NOT NULL,
  currency varchar(3) NOT NULL,
  status varchar(10) NOT NULL DEFAULT 'initiated',
  CONSTRAINT ck_payments_status CHECK (status IN ('initiated', 'pending', 'confirmed', 'failed', 'rejected', 'refunded', 'cancelled', 'expired')),
  payer_phone varchar(20),
  initiated_at timestamptz NOT NULL DEFAULT now(),
  confirmed_at timestamptz,
  confirmed_by uuid,
  failure_reason text,
  provider_response jsonb NOT NULL DEFAULT '{}'::jsonb,
  -- Pending payments not confirmed by then are marked expired by the housekeeping job.
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Uploaded evidence for bank transfers, reviewed by finance staff.
CREATE TABLE payment_proofs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id uuid NOT NULL,
  file_id uuid NOT NULL,
  submitted_by uuid NOT NULL,
  status varchar(10) NOT NULL DEFAULT 'pending',
  CONSTRAINT ck_payment_proofs_status CHECK (status IN ('pending', 'accepted', 'rejected')),
  reviewed_by uuid,
  reviewed_at timestamptz,
  reject_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Money returned to clients.
CREATE TABLE refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id uuid NOT NULL,
  amount numeric(14,2) NOT NULL,
  reason text NOT NULL,
  status varchar(10) NOT NULL DEFAULT 'requested',
  CONSTRAINT ck_refunds_status CHECK (status IN ('requested', 'approved', 'processed', 'rejected')),
  requested_by uuid NOT NULL,
  approved_by uuid,
  processed_at timestamptz,
  provider_reference varchar(120),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Records of promo codes used.
CREATE TABLE promo_redemptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  promo_code_id uuid NOT NULL,
  invoice_id uuid NOT NULL,
  user_id uuid NOT NULL,
  discount_amount numeric(14,2) NOT NULL,
  redeemed_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_promo_redemptions_promo_code_id_invoice_id UNIQUE (promo_code_id, invoice_id)
);

-- Prepaid credit held by a user or organisation.
CREATE TABLE wallets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organisation_id uuid UNIQUE,
  user_id uuid UNIQUE,
  currency varchar(3) NOT NULL,
  balance numeric(14,2) NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ck_wallets_rule1 CHECK ((organisation_id IS NOT NULL) <> (user_id IS NOT NULL)),
  CONSTRAINT ck_wallets_rule2 CHECK (balance >= 0)
);

-- Ledger of every change to a wallet. Balance is always the sum of the ledger.
CREATE TABLE wallet_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  wallet_id uuid NOT NULL,
  txn_type varchar(12) NOT NULL,
  CONSTRAINT ck_wallet_transactions_txn_type CHECK (txn_type IN ('purchase', 'spend', 'refund', 'adjustment', 'expiry')),
  amount numeric(14,2) NOT NULL,
  balance_after numeric(14,2) NOT NULL,
  invoice_id uuid,
  payment_id uuid,
  project_id uuid,
  note text,
  expires_at timestamptz,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Payments owed to and paid to linguists for approved tasks.
CREATE TABLE linguist_payouts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference varchar(20) NOT NULL DEFAULT make_ref('PO', nextval('seq_payout')) UNIQUE,
  user_id uuid NOT NULL,
  payout_account_id uuid,
  period_start date NOT NULL,
  period_end date NOT NULL,
  currency varchar(3) NOT NULL,
  total_amount numeric(14,2) NOT NULL,
  status varchar(10) NOT NULL DEFAULT 'draft',
  CONSTRAINT ck_linguist_payouts_status CHECK (status IN ('draft', 'approved', 'paid', 'failed')),
  approved_by uuid,
  paid_at timestamptz,
  provider_reference varchar(120),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Tasks included in a payout. A task can be paid only once.
CREATE TABLE payout_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payout_id uuid NOT NULL,
  task_id uuid NOT NULL UNIQUE,
  amount numeric(14,2) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- COMMUNICATION AND NOTIFICATIONS
-- ---------------------------------------------------------------------------
-- A message thread, normally one per project.
CREATE TABLE conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_type varchar(10) NOT NULL DEFAULT 'project',
  CONSTRAINT ck_conversations_conversation_type CHECK (conversation_type IN ('project', 'support', 'direct')),
  project_id uuid,
  ticket_id uuid,
  subject varchar(200),
  last_message_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Who can see a conversation and what they have read.
CREATE TABLE conversation_participants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL,
  user_id uuid NOT NULL,
  last_read_at timestamptz,
  is_muted boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_conversation_participants_conversation_id_user_id UNIQUE (conversation_id, user_id)
);

-- Individual messages, including system events and internal staff notes.
CREATE TABLE messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL,
  sender_id uuid,
  message_type varchar(10) NOT NULL DEFAULT 'user',
  CONSTRAINT ck_messages_message_type CHECK (message_type IN ('user', 'system', 'internal')),
  channel varchar(10) NOT NULL DEFAULT 'portal',
  CONSTRAINT ck_messages_channel CHECK (channel IN ('portal', 'email', 'whatsapp', 'sms')),
  body text NOT NULL,
  reply_to_id uuid,
  edited_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);

-- Files attached to messages.
CREATE TABLE message_attachments (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  message_id uuid NOT NULL,
  file_id uuid NOT NULL
);

-- Support requests from clients and linguists.
CREATE TABLE support_tickets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  reference varchar(20) NOT NULL DEFAULT make_ref('TCK', nextval('seq_ticket')) UNIQUE,
  user_id uuid,
  organisation_id uuid,
  project_id uuid,
  subject varchar(200) NOT NULL,
  description text NOT NULL,
  category varchar(20) NOT NULL DEFAULT 'other',
  CONSTRAINT ck_support_tickets_category CHECK (category IN ('technical', 'billing', 'delivery', 'account', 'other')),
  priority varchar(8) NOT NULL DEFAULT 'normal',
  CONSTRAINT ck_support_tickets_priority CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  status varchar(12) NOT NULL DEFAULT 'open',
  CONSTRAINT ck_support_tickets_status CHECK (status IN ('open', 'in_progress', 'waiting', 'resolved', 'closed')),
  source varchar(10) NOT NULL DEFAULT 'portal',
  CONSTRAINT ck_support_tickets_source CHECK (source IN ('portal', 'email', 'whatsapp', 'form')),
  assigned_to uuid,
  first_response_due_at timestamptz,
  first_responded_at timestamptz,
  resolved_at timestamptz,
  satisfaction_rating smallint,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Website contact forms, quick-quote requests and other leads from visitors.
CREATE TABLE enquiries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  enquiry_type varchar(20) NOT NULL DEFAULT 'contact',
  CONSTRAINT ck_enquiries_enquiry_type CHECK (enquiry_type IN ('contact', 'quote', 'voice_audition', 'casting', 'join_team')),
  name varchar(150) NOT NULL,
  email citext,
  phone varchar(20),
  subject varchar(200),
  message text,
  service_interest varchar(30),
  attachments jsonb NOT NULL DEFAULT '[]'::jsonb,
  source varchar(40),
  utm jsonb NOT NULL DEFAULT '{}'::jsonb,
  status varchar(10) NOT NULL DEFAULT 'new',
  CONSTRAINT ck_enquiries_status CHECK (status IN ('new', 'contacted', 'converted', 'closed', 'spam')),
  assigned_to uuid,
  converted_project_id uuid,
  consent_privacy boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- People who asked for updates.
CREATE TABLE newsletter_subscribers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email citext NOT NULL UNIQUE,
  name varchar(150),
  status varchar(12) NOT NULL DEFAULT 'subscribed',
  CONSTRAINT ck_newsletter_subscribers_status CHECK (status IN ('subscribed', 'unsubscribed', 'bounced')),
  source varchar(40),
  subscribed_at timestamptz NOT NULL DEFAULT now(),
  unsubscribed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Editable message templates per event, channel and language.
CREATE TABLE notification_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code varchar(60) NOT NULL,
  channel varchar(10) NOT NULL,
  CONSTRAINT ck_notification_templates_channel CHECK (channel IN ('email', 'sms', 'whatsapp', 'in_app')),
  language_id uuid NOT NULL,
  subject varchar(200),
  body text NOT NULL,
  variables jsonb NOT NULL DEFAULT '[]'::jsonb,
  whatsapp_template_id varchar(100),
  version integer NOT NULL DEFAULT 1,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_notification_templates_code_channel_language_id_version UNIQUE (code, channel, language_id, version)
);

-- Changes to a notification template through the API (create, edit, reset) or by the seeder
-- (seed), plus an "original" row with the text from before the first change (Prompt B10).
CREATE TABLE notification_template_history (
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

-- Events shown in the in-app notification panel.
CREATE TABLE notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  event_type varchar(60) NOT NULL,
  title varchar(200) NOT NULL,
  body text,
  entity_type varchar(20),
  entity_id uuid,
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  is_read boolean NOT NULL DEFAULT false,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Each attempt to send a notification by email, SMS or WhatsApp.
CREATE TABLE notification_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  notification_id uuid,
  user_id uuid,
  template_id uuid,
  channel varchar(10) NOT NULL,
  CONSTRAINT ck_notification_deliveries_channel CHECK (channel IN ('email', 'sms', 'whatsapp', 'in_app')),
  to_address varchar(190) NOT NULL,
  status varchar(10) NOT NULL DEFAULT 'queued',
  CONSTRAINT ck_notification_deliveries_status CHECK (status IN ('queued', 'sent', 'delivered', 'failed', 'bounced')),
  provider_message_id varchar(120),
  error text,
  sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Each user's choice of channels per event.
CREATE TABLE notification_preferences (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  event_type varchar(60) NOT NULL,
  channel varchar(10) NOT NULL,
  CONSTRAINT ck_notification_preferences_channel CHECK (channel IN ('email', 'sms', 'whatsapp', 'in_app')),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_notification_preferences_user_id_event_type_channel UNIQUE (user_id, event_type, channel)
);

-- ---------------------------------------------------------------------------
-- WEBSITE CONTENT (CMS)
-- ---------------------------------------------------------------------------
-- Public pages managed in the CMS.
CREATE TABLE site_pages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug varchar(120) NOT NULL UNIQUE,
  page_type varchar(12) NOT NULL DEFAULT 'custom',
  CONSTRAINT ck_site_pages_page_type CHECK (page_type IN ('landing', 'service', 'about', 'legal', 'custom')),
  title jsonb NOT NULL,
  seo jsonb NOT NULL DEFAULT '{}'::jsonb,
  status varchar(10) NOT NULL DEFAULT 'draft',
  CONSTRAINT ck_site_pages_status CHECK (status IN ('draft', 'published', 'archived')),
  published_at timestamptz,
  updated_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Blocks that make up a page, such as hero, services and statistics.
CREATE TABLE page_sections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  page_id uuid NOT NULL,
  section_type varchar(24) NOT NULL,
  content jsonb NOT NULL DEFAULT '{}'::jsonb,
  sort_order integer NOT NULL DEFAULT 0,
  is_visible boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Snapshots taken on every publish so changes can be compared or restored.
CREATE TABLE content_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_type varchar(20) NOT NULL,
  entity_id uuid NOT NULL,
  version_no integer NOT NULL,
  snapshot jsonb NOT NULL,
  created_by uuid,
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_content_versions_entity_type_entity_id_version_no UNIQUE (entity_type, entity_id, version_no)
);

-- Case studies shown in the portfolio.
CREATE TABLE portfolio_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug varchar(120) NOT NULL UNIQUE,
  title jsonb NOT NULL,
  summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  body jsonb NOT NULL DEFAULT '{}'::jsonb,
  service_id uuid,
  sector varchar(40),
  languages jsonb NOT NULL DEFAULT '[]'::jsonb,
  client_name varchar(150),
  year smallint,
  cover_file_id uuid,
  project_id uuid,
  consent_status varchar(16) NOT NULL DEFAULT 'pending',
  CONSTRAINT ck_portfolio_items_consent_status CHECK (consent_status IN ('pending', 'approved', 'anonymised')),
  consent_record_id uuid,
  is_featured boolean NOT NULL DEFAULT false,
  status varchar(10) NOT NULL DEFAULT 'draft',
  CONSTRAINT ck_portfolio_items_status CHECK (status IN ('draft', 'published', 'archived')),
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Images, audio and video attached to a case study.
CREATE TABLE portfolio_item_media (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  portfolio_item_id uuid NOT NULL,
  file_id uuid NOT NULL,
  caption jsonb NOT NULL DEFAULT '{}'::jsonb,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Partner and client logos.
CREATE TABLE partners (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name varchar(150) NOT NULL,
  logo_file_id uuid,
  website_url text,
  partner_type varchar(12) NOT NULL DEFAULT 'client',
  CONSTRAINT ck_partners_partner_type CHECK (partner_type IN ('partner', 'client', 'sponsor')),
  consent_at timestamptz,
  is_visible boolean NOT NULL DEFAULT false,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Client quotes.
CREATE TABLE testimonials (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  author_name varchar(150) NOT NULL,
  author_role varchar(150),
  organisation_name varchar(150),
  quote jsonb NOT NULL,
  rating smallint,
  avatar_file_id uuid,
  portfolio_item_id uuid,
  consent_record_id uuid,
  is_visible boolean NOT NULL DEFAULT false,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Questions and answers.
CREATE TABLE faqs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  category varchar(30) NOT NULL,
  question jsonb NOT NULL,
  answer jsonb NOT NULL,
  sort_order integer NOT NULL DEFAULT 0,
  is_published boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Articles and resources.
CREATE TABLE blog_posts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug varchar(150) NOT NULL UNIQUE,
  title jsonb NOT NULL,
  excerpt jsonb NOT NULL DEFAULT '{}'::jsonb,
  body jsonb NOT NULL,
  cover_file_id uuid,
  author_id uuid,
  tags text[] NOT NULL DEFAULT '{}',
  seo jsonb NOT NULL DEFAULT '{}'::jsonb,
  status varchar(10) NOT NULL DEFAULT 'draft',
  CONSTRAINT ck_blog_posts_status CHECK (status IN ('draft', 'published', 'archived')),
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- People shown on the About page.
CREATE TABLE team_members (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid,
  name varchar(150) NOT NULL,
  role_title jsonb NOT NULL,
  bio jsonb NOT NULL DEFAULT '{}'::jsonb,
  photo_file_id uuid,
  is_public boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Headline numbers on the landing page.
CREATE TABLE site_stats (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  stat_key varchar(40) NOT NULL UNIQUE,
  label jsonb NOT NULL,
  value_number numeric(14,2) NOT NULL,
  is_automatic boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- CONSENT, COMPLIANCE AND AUDIT
-- ---------------------------------------------------------------------------
-- Versions of terms, privacy policy and other agreements.
CREATE TABLE legal_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  doc_type varchar(14) NOT NULL,
  CONSTRAINT ck_legal_documents_doc_type CHECK (doc_type IN ('terms', 'privacy', 'refund', 'nda', 'cookies', 'voice_licence')),
  version varchar(20) NOT NULL,
  content_file_id uuid,
  body text,
  effective_from date NOT NULL,
  is_current boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_legal_documents_doc_type_version UNIQUE (doc_type, version)
);

-- Proof of what each person agreed to and when. Withdrawal is recorded, never deleted.
CREATE TABLE consent_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  project_id uuid,
  consent_type varchar(18) NOT NULL,
  CONSTRAINT ck_consent_records_consent_type CHECK (consent_type IN ('terms', 'privacy', 'nda', 'ai_training', 'portfolio_use', 'voice_licence', 'marketing')),
  granted boolean NOT NULL,
  document_id uuid,
  granted_at timestamptz NOT NULL DEFAULT now(),
  withdrawn_at timestamptz,
  ip_address inet,
  evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Privacy requests: export, correction and deletion.
CREATE TABLE data_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  request_type varchar(12) NOT NULL,
  CONSTRAINT ck_data_requests_request_type CHECK (request_type IN ('export', 'correction', 'deletion')),
  status varchar(12) NOT NULL DEFAULT 'received',
  CONSTRAINT ck_data_requests_status CHECK (status IN ('received', 'in_progress', 'completed', 'rejected')),
  details text,
  handled_by uuid,
  due_at date,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Append-only record of important actions. Rows are never updated or deleted.
CREATE TABLE audit_logs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor_id uuid,
  action varchar(60) NOT NULL,
  entity_type varchar(30),
  entity_id uuid,
  before_data jsonb,
  after_data jsonb,
  ip_address inet,
  user_agent text,
  occurred_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- AI AND TRAINING DATA
-- ---------------------------------------------------------------------------
-- Collections of consented audio and transcripts for training.
CREATE TABLE ai_datasets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name varchar(150) NOT NULL UNIQUE,
  purpose text,
  language_id uuid NOT NULL,
  status varchar(10) NOT NULL DEFAULT 'building',
  CONSTRAINT ck_ai_datasets_status CHECK (status IN ('building', 'ready', 'frozen', 'retired')),
  consent_basis varchar(20) NOT NULL DEFAULT 'opt_in',
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Audio and transcript pairs in a dataset.
CREATE TABLE ai_dataset_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dataset_id uuid NOT NULL,
  file_id uuid NOT NULL,
  transcript_id uuid,
  consent_record_id uuid NOT NULL,
  language_id uuid NOT NULL,
  dialect varchar(40),
  speaker_gender varchar(10),
  speaker_age_range varchar(12),
  duration_seconds numeric(10,2) NOT NULL,
  quality_score numeric(4,2),
  data_split varchar(5) NOT NULL DEFAULT 'train',
  CONSTRAINT ck_ai_dataset_items_data_split CHECK (data_split IN ('train', 'val', 'test')),
  excluded boolean NOT NULL DEFAULT false,
  excluded_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_ai_dataset_items_dataset_id_file_id UNIQUE (dataset_id, file_id)
);

-- Trained models and their measured quality.
CREATE TABLE ai_models (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name varchar(100) NOT NULL,
  version varchar(30) NOT NULL,
  model_type varchar(5) NOT NULL,
  CONSTRAINT ck_ai_models_model_type CHECK (model_type IN ('asr', 'mt', 'tts')),
  base_model varchar(100),
  dataset_id uuid,
  metrics jsonb NOT NULL DEFAULT '{}'::jsonb,
  status varchar(10) NOT NULL DEFAULT 'training',
  CONSTRAINT ck_ai_models_status CHECK (status IN ('training', 'testing', 'deployed', 'retired')),
  storage_ref text,
  deployed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_ai_models_name_version UNIQUE (name, version)
);

-- Each time a model is run on a customer file.
CREATE TABLE ai_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  model_id uuid NOT NULL,
  service_request_id uuid,
  input_file_id uuid NOT NULL,
  output_transcript_id uuid,
  job_type varchar(5) NOT NULL,
  CONSTRAINT ck_ai_jobs_job_type CHECK (job_type IN ('asr', 'mt', 'tts')),
  status varchar(10) NOT NULL DEFAULT 'queued',
  CONSTRAINT ck_ai_jobs_status CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
  average_confidence numeric(5,4),
  cost numeric(12,4),
  started_at timestamptz,
  finished_at timestamptz,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- SYSTEM AND SETTINGS
-- ---------------------------------------------------------------------------
-- Business and system settings editable in the admin portal.
CREATE TABLE settings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  setting_key varchar(80) NOT NULL UNIQUE,
  value jsonb NOT NULL,
  category varchar(30) NOT NULL,
  description text,
  updated_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Inbound callbacks from payment, SMS and WhatsApp providers, stored before processing.
CREATE TABLE webhook_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  provider varchar(40) NOT NULL,
  event_id varchar(120) NOT NULL,
  event_type varchar(80),
  payload jsonb NOT NULL,
  status varchar(10) NOT NULL DEFAULT 'received',
  CONSTRAINT ck_webhook_events_status CHECK (status IN ('received', 'processed', 'failed', 'ignored')),
  processed_at timestamptz,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_webhook_events_provider_event_id UNIQUE (provider, event_id)
);

-- Idempotency-Key replay store for client endpoints that create or change orders. The first
-- response is kept so a retry with the same key and body gets it again; removed after expiry.
CREATE TABLE idempotency_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  scope varchar(120) NOT NULL,
  key_hash varchar(64) NOT NULL,
  request_hash varchar(64) NOT NULL,
  status varchar(10) NOT NULL DEFAULT 'pending',
  CONSTRAINT ck_idempotency_keys_status CHECK (status IN ('pending', 'completed')),
  response_status smallint,
  response_body jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  CONSTRAINT uq_idempotency_keys_user_id_scope_key_hash UNIQUE (user_id, scope, key_hash)
);

-- Filters that staff save in the admin portal.
CREATE TABLE saved_views (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  view_scope varchar(16) NOT NULL,
  CONSTRAINT ck_saved_views_view_scope CHECK (view_scope IN ('requests', 'tasks', 'clients', 'payments', 'tickets')),
  name varchar(80) NOT NULL,
  filters jsonb NOT NULL,
  is_shared boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Private staff notes on requests, clients, tasks and other records.
CREATE TABLE internal_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_type varchar(20) NOT NULL,
  entity_id uuid NOT NULL,
  author_id uuid NOT NULL,
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Labels such as Priority or Voice-over used to organise records.
CREATE TABLE tags (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name varchar(50) NOT NULL UNIQUE,
  colour varchar(7) NOT NULL DEFAULT '#1E6B45',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Applies tags to any record.
CREATE TABLE entity_tags (
  tag_id uuid NOT NULL,
  entity_type varchar(20) NOT NULL,
  entity_id uuid NOT NULL,
  PRIMARY KEY (tag_id, entity_type, entity_id)
);

-- ---------------------------------------------------------------------------
-- INDEXES
-- ---------------------------------------------------------------------------
CREATE INDEX ix_users_user_type ON users (user_type);
CREATE INDEX ix_users_status ON users (status);
CREATE INDEX ix_permissions_module ON permissions (module);
CREATE INDEX ix_user_roles_user_id ON user_roles (user_id);
CREATE INDEX ix_project_officers_user_id ON project_officers (user_id);
CREATE INDEX ix_organisations_name ON organisations (name);
CREATE INDEX ix_organisation_members_organisation_id ON organisation_members (organisation_id);
CREATE INDEX ix_organisation_members_user_id ON organisation_members (user_id);
CREATE INDEX ix_user_sessions_user_id ON user_sessions (user_id);
CREATE INDEX ix_user_sessions_expires_at ON user_sessions (expires_at);
CREATE INDEX ix_auth_tokens_user_id ON auth_tokens (user_id);
CREATE INDEX ix_api_keys_organisation_id ON api_keys (organisation_id);
CREATE INDEX ix_api_keys_key_prefix ON api_keys (key_prefix);
CREATE INDEX ix_login_attempts_identifier ON login_attempts (identifier);
CREATE INDEX ix_login_attempts_ip_address ON login_attempts (ip_address);
CREATE INDEX ix_login_attempts_attempted_at ON login_attempts (attempted_at);
CREATE INDEX ix_price_rules_service_id ON price_rules (service_id);
CREATE INDEX ix_price_rules_service_id_source_language_id_target_language ON price_rules (service_id, source_language_id, target_language_id, currency);
CREATE INDEX ix_exchange_rates_base_currency_quote_currency_effective_fro ON exchange_rates (base_currency, quote_currency, effective_from);
CREATE INDEX ix_projects_organisation_id ON projects (organisation_id);
CREATE INDEX ix_projects_client_user_id ON projects (client_user_id);
CREATE INDEX ix_projects_status ON projects (status);
CREATE INDEX ix_projects_assigned_officer_id ON projects (assigned_officer_id);
CREATE INDEX ix_projects_client_user_id_status ON projects (client_user_id, status);
CREATE INDEX ix_projects_status_deadline_at ON projects (status, deadline_at);
CREATE INDEX ix_files_project_id ON files (project_id);
CREATE INDEX ix_files_delete_after ON files (delete_after);
CREATE INDEX ix_files_project_id_kind ON files (project_id, kind);
CREATE INDEX ix_service_requests_project_id ON service_requests (project_id);
CREATE INDEX ix_service_requests_service_id ON service_requests (service_id);
CREATE INDEX ix_service_requests_status ON service_requests (status);
CREATE INDEX ix_service_requests_due_at ON service_requests (due_at);
CREATE INDEX ix_service_requests_assigned_officer_id ON service_requests (assigned_officer_id);
CREATE INDEX ix_service_requests_service_id_status ON service_requests (service_id, status);
CREATE INDEX ix_service_requests_assigned_officer_id_status ON service_requests (assigned_officer_id, status);
CREATE INDEX ix_status_history_entity_type_entity_id_changed_at ON status_history (entity_type, entity_id, changed_at);
CREATE INDEX ix_tasks_service_request_id ON tasks (service_request_id);
CREATE INDEX ix_tasks_assignee_id ON tasks (assignee_id);
CREATE INDEX ix_tasks_status ON tasks (status);
CREATE INDEX ix_tasks_due_at ON tasks (due_at);
CREATE INDEX ix_tasks_assignee_id_status ON tasks (assignee_id, status);
CREATE INDEX ix_tasks_service_request_id_sequence ON tasks (service_request_id, sequence);
CREATE INDEX ix_deliverables_service_request_id ON deliverables (service_request_id);
CREATE INDEX ix_revision_requests_deliverable_id ON revision_requests (deliverable_id);
CREATE INDEX ix_revision_requests_status ON revision_requests (status);
CREATE INDEX ix_revision_comments_revision_request_id ON revision_comments (revision_request_id);
CREATE INDEX ix_transcripts_service_request_id ON transcripts (service_request_id);
CREATE INDEX ix_transcript_speakers_transcript_id ON transcript_speakers (transcript_id);
CREATE INDEX ix_transcript_segments_transcript_id_start_ms ON transcript_segments (transcript_id, start_ms);
CREATE INDEX ix_subtitle_tracks_service_request_id ON subtitle_tracks (service_request_id);
CREATE INDEX ix_quality_reviews_task_id ON quality_reviews (task_id);
CREATE INDEX ix_quality_reviews_reviewer_id ON quality_reviews (reviewer_id);
CREATE INDEX ix_review_checklist_results_review_id ON review_checklist_results (review_id);
CREATE INDEX ix_style_guides_organisation_id ON style_guides (organisation_id);
CREATE INDEX ix_glossaries_organisation_id ON glossaries (organisation_id);
CREATE INDEX ix_glossary_terms_glossary_id ON glossary_terms (glossary_id);
CREATE INDEX ix_translation_memory_source_language_id_target_language_id_ ON translation_memory (source_language_id, target_language_id, source_hash);
CREATE INDEX ix_linguist_skills_linguist_id ON linguist_skills (linguist_id);
CREATE INDEX ix_voice_samples_voice_artist_id ON voice_samples (voice_artist_id);
CREATE INDEX ix_payout_accounts_user_id ON payout_accounts (user_id);
CREATE INDEX ix_quotes_project_id ON quotes (project_id);
CREATE INDEX ix_quote_items_quote_id ON quote_items (quote_id);
CREATE INDEX ix_invoices_project_id ON invoices (project_id);
CREATE INDEX ix_invoices_client_user_id ON invoices (client_user_id);
CREATE INDEX ix_invoices_status ON invoices (status);
CREATE INDEX ix_invoices_due_at ON invoices (due_at);
CREATE INDEX ix_invoice_items_invoice_id ON invoice_items (invoice_id);
CREATE INDEX ix_payments_invoice_id ON payments (invoice_id);
CREATE INDEX ix_payments_status ON payments (status);
CREATE INDEX ix_payments_invoice_id_status ON payments (invoice_id, status);
CREATE INDEX ix_payments_status_expires_at ON payments (status, expires_at);
CREATE INDEX ix_idempotency_keys_expires_at ON idempotency_keys (expires_at);
CREATE INDEX ix_payment_proofs_payment_id ON payment_proofs (payment_id);
CREATE INDEX ix_refunds_payment_id ON refunds (payment_id);
CREATE INDEX ix_wallet_transactions_wallet_id ON wallet_transactions (wallet_id);
CREATE INDEX ix_linguist_payouts_user_id ON linguist_payouts (user_id);
CREATE INDEX ix_linguist_payouts_status ON linguist_payouts (status);
CREATE INDEX ix_payout_items_payout_id ON payout_items (payout_id);
CREATE INDEX ix_conversations_project_id ON conversations (project_id);
CREATE INDEX ix_conversations_last_message_at ON conversations (last_message_at);
CREATE INDEX ix_conversation_participants_user_id ON conversation_participants (user_id);
CREATE INDEX ix_messages_conversation_id_created_at ON messages (conversation_id, created_at);
CREATE INDEX ix_message_attachments_message_id ON message_attachments (message_id);
CREATE INDEX ix_support_tickets_user_id ON support_tickets (user_id);
CREATE INDEX ix_support_tickets_status ON support_tickets (status);
CREATE INDEX ix_support_tickets_assigned_to ON support_tickets (assigned_to);
CREATE INDEX ix_enquiries_status ON enquiries (status);
CREATE INDEX ix_notifications_user_id_is_read_created_at ON notifications (user_id, is_read, created_at);
CREATE INDEX ix_notification_deliveries_notification_id ON notification_deliveries (notification_id);
CREATE INDEX ix_notification_deliveries_status ON notification_deliveries (status);
CREATE INDEX ix_notification_template_history_template_id ON notification_template_history (template_id, changed_at);
CREATE INDEX ix_page_sections_page_id_sort_order ON page_sections (page_id, sort_order);
CREATE INDEX ix_portfolio_items_service_id ON portfolio_items (service_id);
CREATE INDEX ix_portfolio_item_media_portfolio_item_id ON portfolio_item_media (portfolio_item_id);
CREATE INDEX ix_faqs_category ON faqs (category);
CREATE INDEX ix_blog_posts_published_at ON blog_posts (published_at);
CREATE INDEX ix_consent_records_user_id ON consent_records (user_id);
CREATE INDEX ix_consent_records_user_id_consent_type ON consent_records (user_id, consent_type);
CREATE INDEX ix_audit_logs_actor_id ON audit_logs (actor_id);
CREATE INDEX ix_audit_logs_action ON audit_logs (action);
CREATE INDEX ix_audit_logs_entity_type_entity_id ON audit_logs (entity_type, entity_id);
CREATE INDEX ix_audit_logs_occurred_at ON audit_logs (occurred_at);
-- Prompt B11: date ranges the admin reports filter on.
CREATE INDEX ix_service_requests_created_at ON service_requests (created_at);
CREATE INDEX ix_projects_submitted_at ON projects (submitted_at);
CREATE INDEX ix_tasks_approved_at ON tasks (approved_at);
CREATE INDEX ix_deliverables_delivered_at ON deliverables (delivered_at);
CREATE INDEX ix_quality_reviews_reviewed_at ON quality_reviews (reviewed_at);
CREATE INDEX ix_revision_requests_created_at ON revision_requests (created_at);
CREATE INDEX ix_invoices_issued_at ON invoices (issued_at);
CREATE INDEX ix_payments_initiated_at ON payments (initiated_at);
CREATE INDEX ix_payments_confirmed_at ON payments (confirmed_at);
CREATE INDEX ix_users_user_type_created_at ON users (user_type, created_at);
CREATE INDEX ix_enquiries_created_at ON enquiries (created_at);
CREATE INDEX ix_support_tickets_created_at ON support_tickets (created_at);
CREATE INDEX ix_support_tickets_resolved_at ON support_tickets (resolved_at);
CREATE INDEX ix_notification_deliveries_created_at ON notification_deliveries (created_at);
CREATE INDEX ix_webhook_events_created_at ON webhook_events (created_at);
CREATE INDEX ix_files_created_at ON files (created_at);
CREATE INDEX ix_files_scan_status ON files (scan_status);
CREATE INDEX ix_ai_dataset_items_dataset_id ON ai_dataset_items (dataset_id);
CREATE INDEX ix_ai_jobs_service_request_id ON ai_jobs (service_request_id);
CREATE INDEX ix_ai_jobs_status ON ai_jobs (status);
CREATE INDEX ix_saved_views_user_id ON saved_views (user_id);
CREATE INDEX ix_internal_notes_entity_type_entity_id ON internal_notes (entity_type, entity_id);

-- Search helpers
CREATE INDEX ix_projects_title_trgm ON projects USING gin (title gin_trgm_ops);
CREATE INDEX ix_users_name_trgm ON users USING gin (full_name gin_trgm_ops);
CREATE INDEX ix_glossary_terms_trgm ON glossary_terms USING gin (source_term gin_trgm_ops);
CREATE INDEX ix_transcript_segments_fts ON transcript_segments USING gin (to_tsvector('simple', text));

-- ---------------------------------------------------------------------------
-- FOREIGN KEYS
-- ---------------------------------------------------------------------------
ALTER TABLE users ADD CONSTRAINT fk_users_avatar_file_id FOREIGN KEY (avatar_file_id) REFERENCES files (id) ON DELETE SET NULL;
ALTER TABLE role_permissions ADD CONSTRAINT fk_role_permissions_role_id FOREIGN KEY (role_id) REFERENCES roles (id) ON DELETE CASCADE;
ALTER TABLE role_permissions ADD CONSTRAINT fk_role_permissions_permission_id FOREIGN KEY (permission_id) REFERENCES permissions (id) ON DELETE CASCADE;
ALTER TABLE user_roles ADD CONSTRAINT fk_user_roles_user_id FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE;
ALTER TABLE user_roles ADD CONSTRAINT fk_user_roles_role_id FOREIGN KEY (role_id) REFERENCES roles (id) ON DELETE RESTRICT;
ALTER TABLE user_roles ADD CONSTRAINT fk_user_roles_assigned_by FOREIGN KEY (assigned_by) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE project_officers ADD CONSTRAINT fk_project_officers_project_id FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE CASCADE;
ALTER TABLE project_officers ADD CONSTRAINT fk_project_officers_user_id FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE;
ALTER TABLE project_officers ADD CONSTRAINT fk_project_officers_assigned_by FOREIGN KEY (assigned_by) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE organisations ADD CONSTRAINT fk_organisations_owner_user_id FOREIGN KEY (owner_user_id) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE organisations ADD CONSTRAINT fk_organisations_account_manager_id FOREIGN KEY (account_manager_id) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE organisation_members ADD CONSTRAINT fk_organisation_members_organisation_id FOREIGN KEY (organisation_id) REFERENCES organisations (id) ON DELETE CASCADE;
ALTER TABLE organisation_members ADD CONSTRAINT fk_organisation_members_user_id FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE;
ALTER TABLE organisation_members ADD CONSTRAINT fk_organisation_members_invited_by FOREIGN KEY (invited_by) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE user_sessions ADD CONSTRAINT fk_user_sessions_user_id FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE;
ALTER TABLE auth_tokens ADD CONSTRAINT fk_auth_tokens_user_id FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE;
ALTER TABLE api_keys ADD CONSTRAINT fk_api_keys_organisation_id FOREIGN KEY (organisation_id) REFERENCES organisations (id) ON DELETE CASCADE;
ALTER TABLE api_keys ADD CONSTRAINT fk_api_keys_created_by FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE RESTRICT;
ALTER TABLE login_attempts ADD CONSTRAINT fk_login_attempts_user_id FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE service_languages ADD CONSTRAINT fk_service_languages_service_id FOREIGN KEY (service_id) REFERENCES services (id) ON DELETE CASCADE;
ALTER TABLE service_languages ADD CONSTRAINT fk_service_languages_source_language_id FOREIGN KEY (source_language_id) REFERENCES languages (id) ON DELETE RESTRICT;
ALTER TABLE service_languages ADD CONSTRAINT fk_service_languages_target_language_id FOREIGN KEY (target_language_id) REFERENCES languages (id) ON DELETE RESTRICT;
ALTER TABLE turnaround_options ADD CONSTRAINT fk_turnaround_options_service_id FOREIGN KEY (service_id) REFERENCES services (id) ON DELETE CASCADE;
ALTER TABLE price_rules ADD CONSTRAINT fk_price_rules_service_id FOREIGN KEY (service_id) REFERENCES services (id) ON DELETE RESTRICT;
ALTER TABLE price_rules ADD CONSTRAINT fk_price_rules_source_language_id FOREIGN KEY (source_language_id) REFERENCES languages (id) ON DELETE RESTRICT;
ALTER TABLE price_rules ADD CONSTRAINT fk_price_rules_target_language_id FOREIGN KEY (target_language_id) REFERENCES languages (id) ON DELETE RESTRICT;
ALTER TABLE price_rules ADD CONSTRAINT fk_price_rules_created_by FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE price_modifiers ADD CONSTRAINT fk_price_modifiers_service_id FOREIGN KEY (service_id) REFERENCES services (id) ON DELETE CASCADE;
ALTER TABLE exchange_rates ADD CONSTRAINT fk_exchange_rates_set_by FOREIGN KEY (set_by) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE prepaid_bundles ADD CONSTRAINT fk_prepaid_bundles_service_id FOREIGN KEY (service_id) REFERENCES services (id) ON DELETE SET NULL;
ALTER TABLE projects ADD CONSTRAINT fk_projects_organisation_id FOREIGN KEY (organisation_id) REFERENCES organisations (id) ON DELETE SET NULL;
ALTER TABLE projects ADD CONSTRAINT fk_projects_client_user_id FOREIGN KEY (client_user_id) REFERENCES users (id) ON DELETE RESTRICT;
ALTER TABLE projects ADD CONSTRAINT fk_projects_assigned_officer_id FOREIGN KEY (assigned_officer_id) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE files ADD CONSTRAINT fk_files_project_id FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE SET NULL;
ALTER TABLE files ADD CONSTRAINT fk_files_uploaded_by FOREIGN KEY (uploaded_by) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE service_requests ADD CONSTRAINT fk_service_requests_project_id FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE CASCADE;
ALTER TABLE service_requests ADD CONSTRAINT fk_service_requests_service_id FOREIGN KEY (service_id) REFERENCES services (id) ON DELETE RESTRICT;
ALTER TABLE service_requests ADD CONSTRAINT fk_service_requests_file_id FOREIGN KEY (file_id) REFERENCES files (id) ON DELETE SET NULL;
ALTER TABLE service_requests ADD CONSTRAINT fk_service_requests_source_language_id FOREIGN KEY (source_language_id) REFERENCES languages (id) ON DELETE RESTRICT;
ALTER TABLE service_requests ADD CONSTRAINT fk_service_requests_target_language_id FOREIGN KEY (target_language_id) REFERENCES languages (id) ON DELETE RESTRICT;
ALTER TABLE service_requests ADD CONSTRAINT fk_service_requests_turnaround_id FOREIGN KEY (turnaround_id) REFERENCES turnaround_options (id) ON DELETE SET NULL;
ALTER TABLE service_requests ADD CONSTRAINT fk_service_requests_assigned_officer_id FOREIGN KEY (assigned_officer_id) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE status_history ADD CONSTRAINT fk_status_history_changed_by FOREIGN KEY (changed_by) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE tasks ADD CONSTRAINT fk_tasks_service_request_id FOREIGN KEY (service_request_id) REFERENCES service_requests (id) ON DELETE CASCADE;
ALTER TABLE tasks ADD CONSTRAINT fk_tasks_assignee_id FOREIGN KEY (assignee_id) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE deliverables ADD CONSTRAINT fk_deliverables_service_request_id FOREIGN KEY (service_request_id) REFERENCES service_requests (id) ON DELETE CASCADE;
ALTER TABLE deliverables ADD CONSTRAINT fk_deliverables_file_id FOREIGN KEY (file_id) REFERENCES files (id) ON DELETE RESTRICT;
ALTER TABLE deliverables ADD CONSTRAINT fk_deliverables_created_by FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE revision_requests ADD CONSTRAINT fk_revision_requests_deliverable_id FOREIGN KEY (deliverable_id) REFERENCES deliverables (id) ON DELETE CASCADE;
ALTER TABLE revision_requests ADD CONSTRAINT fk_revision_requests_requested_by FOREIGN KEY (requested_by) REFERENCES users (id) ON DELETE RESTRICT;
ALTER TABLE revision_requests ADD CONSTRAINT fk_revision_requests_resolved_by FOREIGN KEY (resolved_by) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE revision_comments ADD CONSTRAINT fk_revision_comments_revision_request_id FOREIGN KEY (revision_request_id) REFERENCES revision_requests (id) ON DELETE CASCADE;
ALTER TABLE revision_comments ADD CONSTRAINT fk_revision_comments_author_id FOREIGN KEY (author_id) REFERENCES users (id) ON DELETE RESTRICT;
ALTER TABLE transcripts ADD CONSTRAINT fk_transcripts_service_request_id FOREIGN KEY (service_request_id) REFERENCES service_requests (id) ON DELETE CASCADE;
ALTER TABLE transcripts ADD CONSTRAINT fk_transcripts_file_id FOREIGN KEY (file_id) REFERENCES files (id) ON DELETE RESTRICT;
ALTER TABLE transcripts ADD CONSTRAINT fk_transcripts_language_id FOREIGN KEY (language_id) REFERENCES languages (id) ON DELETE RESTRICT;
ALTER TABLE transcripts ADD CONSTRAINT fk_transcripts_created_by FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE transcript_speakers ADD CONSTRAINT fk_transcript_speakers_transcript_id FOREIGN KEY (transcript_id) REFERENCES transcripts (id) ON DELETE CASCADE;
ALTER TABLE transcript_segments ADD CONSTRAINT fk_transcript_segments_transcript_id FOREIGN KEY (transcript_id) REFERENCES transcripts (id) ON DELETE CASCADE;
ALTER TABLE transcript_segments ADD CONSTRAINT fk_transcript_segments_speaker_id FOREIGN KEY (speaker_id) REFERENCES transcript_speakers (id) ON DELETE SET NULL;
ALTER TABLE transcript_segments ADD CONSTRAINT fk_transcript_segments_edited_by FOREIGN KEY (edited_by) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE subtitle_tracks ADD CONSTRAINT fk_subtitle_tracks_service_request_id FOREIGN KEY (service_request_id) REFERENCES service_requests (id) ON DELETE CASCADE;
ALTER TABLE subtitle_tracks ADD CONSTRAINT fk_subtitle_tracks_language_id FOREIGN KEY (language_id) REFERENCES languages (id) ON DELETE RESTRICT;
ALTER TABLE subtitle_cues ADD CONSTRAINT fk_subtitle_cues_track_id FOREIGN KEY (track_id) REFERENCES subtitle_tracks (id) ON DELETE CASCADE;
ALTER TABLE translation_units ADD CONSTRAINT fk_translation_units_service_request_id FOREIGN KEY (service_request_id) REFERENCES service_requests (id) ON DELETE CASCADE;
ALTER TABLE translation_units ADD CONSTRAINT fk_translation_units_source_language_id FOREIGN KEY (source_language_id) REFERENCES languages (id) ON DELETE RESTRICT;
ALTER TABLE translation_units ADD CONSTRAINT fk_translation_units_target_language_id FOREIGN KEY (target_language_id) REFERENCES languages (id) ON DELETE RESTRICT;
ALTER TABLE translation_units ADD CONSTRAINT fk_translation_units_edited_by FOREIGN KEY (edited_by) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE translation_units ADD CONSTRAINT fk_translation_units_reviewed_by FOREIGN KEY (reviewed_by) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE voice_lines ADD CONSTRAINT fk_voice_lines_service_request_id FOREIGN KEY (service_request_id) REFERENCES service_requests (id) ON DELETE CASCADE;
ALTER TABLE voice_lines ADD CONSTRAINT fk_voice_lines_voice_artist_id FOREIGN KEY (voice_artist_id) REFERENCES voice_artists (id) ON DELETE SET NULL;
ALTER TABLE voice_lines ADD CONSTRAINT fk_voice_lines_recording_file_id FOREIGN KEY (recording_file_id) REFERENCES files (id) ON DELETE SET NULL;
ALTER TABLE quality_reviews ADD CONSTRAINT fk_quality_reviews_task_id FOREIGN KEY (task_id) REFERENCES tasks (id) ON DELETE RESTRICT;
ALTER TABLE quality_reviews ADD CONSTRAINT fk_quality_reviews_deliverable_id FOREIGN KEY (deliverable_id) REFERENCES deliverables (id) ON DELETE SET NULL;
ALTER TABLE quality_reviews ADD CONSTRAINT fk_quality_reviews_reviewer_id FOREIGN KEY (reviewer_id) REFERENCES users (id) ON DELETE RESTRICT;
ALTER TABLE review_checklist_templates ADD CONSTRAINT fk_review_checklist_templates_service_id FOREIGN KEY (service_id) REFERENCES services (id) ON DELETE CASCADE;
ALTER TABLE review_checklist_results ADD CONSTRAINT fk_review_checklist_results_review_id FOREIGN KEY (review_id) REFERENCES quality_reviews (id) ON DELETE CASCADE;
ALTER TABLE review_checklist_results ADD CONSTRAINT fk_review_checklist_results_template_id FOREIGN KEY (template_id) REFERENCES review_checklist_templates (id) ON DELETE RESTRICT;
ALTER TABLE style_guides ADD CONSTRAINT fk_style_guides_organisation_id FOREIGN KEY (organisation_id) REFERENCES organisations (id) ON DELETE CASCADE;
ALTER TABLE style_guides ADD CONSTRAINT fk_style_guides_service_id FOREIGN KEY (service_id) REFERENCES services (id) ON DELETE CASCADE;
ALTER TABLE style_guides ADD CONSTRAINT fk_style_guides_updated_by FOREIGN KEY (updated_by) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE glossaries ADD CONSTRAINT fk_glossaries_organisation_id FOREIGN KEY (organisation_id) REFERENCES organisations (id) ON DELETE CASCADE;
ALTER TABLE glossaries ADD CONSTRAINT fk_glossaries_source_language_id FOREIGN KEY (source_language_id) REFERENCES languages (id) ON DELETE RESTRICT;
ALTER TABLE glossaries ADD CONSTRAINT fk_glossaries_target_language_id FOREIGN KEY (target_language_id) REFERENCES languages (id) ON DELETE RESTRICT;
ALTER TABLE glossary_terms ADD CONSTRAINT fk_glossary_terms_glossary_id FOREIGN KEY (glossary_id) REFERENCES glossaries (id) ON DELETE CASCADE;
ALTER TABLE translation_memory ADD CONSTRAINT fk_translation_memory_organisation_id FOREIGN KEY (organisation_id) REFERENCES organisations (id) ON DELETE CASCADE;
ALTER TABLE translation_memory ADD CONSTRAINT fk_translation_memory_source_language_id FOREIGN KEY (source_language_id) REFERENCES languages (id) ON DELETE RESTRICT;
ALTER TABLE translation_memory ADD CONSTRAINT fk_translation_memory_target_language_id FOREIGN KEY (target_language_id) REFERENCES languages (id) ON DELETE RESTRICT;
ALTER TABLE translation_memory ADD CONSTRAINT fk_translation_memory_origin_unit_id FOREIGN KEY (origin_unit_id) REFERENCES translation_units (id) ON DELETE SET NULL;
ALTER TABLE translation_memory ADD CONSTRAINT fk_translation_memory_created_by FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE linguist_profiles ADD CONSTRAINT fk_linguist_profiles_user_id FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE;
ALTER TABLE linguist_skills ADD CONSTRAINT fk_linguist_skills_linguist_id FOREIGN KEY (linguist_id) REFERENCES linguist_profiles (id) ON DELETE CASCADE;
ALTER TABLE linguist_skills ADD CONSTRAINT fk_linguist_skills_service_id FOREIGN KEY (service_id) REFERENCES services (id) ON DELETE RESTRICT;
ALTER TABLE linguist_skills ADD CONSTRAINT fk_linguist_skills_language_id FOREIGN KEY (language_id) REFERENCES languages (id) ON DELETE RESTRICT;
ALTER TABLE voice_artists ADD CONSTRAINT fk_voice_artists_user_id FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE voice_artists ADD CONSTRAINT fk_voice_artists_photo_file_id FOREIGN KEY (photo_file_id) REFERENCES files (id) ON DELETE SET NULL;
ALTER TABLE voice_samples ADD CONSTRAINT fk_voice_samples_voice_artist_id FOREIGN KEY (voice_artist_id) REFERENCES voice_artists (id) ON DELETE CASCADE;
ALTER TABLE voice_samples ADD CONSTRAINT fk_voice_samples_file_id FOREIGN KEY (file_id) REFERENCES files (id) ON DELETE RESTRICT;
ALTER TABLE voice_samples ADD CONSTRAINT fk_voice_samples_language_id FOREIGN KEY (language_id) REFERENCES languages (id) ON DELETE RESTRICT;
ALTER TABLE payout_accounts ADD CONSTRAINT fk_payout_accounts_user_id FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE;
ALTER TABLE quotes ADD CONSTRAINT fk_quotes_project_id FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE CASCADE;
ALTER TABLE quotes ADD CONSTRAINT fk_quotes_prepared_by FOREIGN KEY (prepared_by) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE quotes ADD CONSTRAINT fk_quotes_accepted_by FOREIGN KEY (accepted_by) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE quote_items ADD CONSTRAINT fk_quote_items_quote_id FOREIGN KEY (quote_id) REFERENCES quotes (id) ON DELETE CASCADE;
ALTER TABLE quote_items ADD CONSTRAINT fk_quote_items_service_request_id FOREIGN KEY (service_request_id) REFERENCES service_requests (id) ON DELETE SET NULL;
ALTER TABLE invoices ADD CONSTRAINT fk_invoices_project_id FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE RESTRICT;
ALTER TABLE invoices ADD CONSTRAINT fk_invoices_quote_id FOREIGN KEY (quote_id) REFERENCES quotes (id) ON DELETE SET NULL;
ALTER TABLE invoices ADD CONSTRAINT fk_invoices_organisation_id FOREIGN KEY (organisation_id) REFERENCES organisations (id) ON DELETE SET NULL;
ALTER TABLE invoices ADD CONSTRAINT fk_invoices_client_user_id FOREIGN KEY (client_user_id) REFERENCES users (id) ON DELETE RESTRICT;
ALTER TABLE invoices ADD CONSTRAINT fk_invoices_promo_code_id FOREIGN KEY (promo_code_id) REFERENCES promo_codes (id) ON DELETE SET NULL;
ALTER TABLE invoices ADD CONSTRAINT fk_invoices_pdf_file_id FOREIGN KEY (pdf_file_id) REFERENCES files (id) ON DELETE SET NULL;
ALTER TABLE invoice_items ADD CONSTRAINT fk_invoice_items_invoice_id FOREIGN KEY (invoice_id) REFERENCES invoices (id) ON DELETE CASCADE;
ALTER TABLE invoice_items ADD CONSTRAINT fk_invoice_items_service_request_id FOREIGN KEY (service_request_id) REFERENCES service_requests (id) ON DELETE SET NULL;
ALTER TABLE payments ADD CONSTRAINT fk_payments_invoice_id FOREIGN KEY (invoice_id) REFERENCES invoices (id) ON DELETE RESTRICT;
ALTER TABLE payments ADD CONSTRAINT fk_payments_client_user_id FOREIGN KEY (client_user_id) REFERENCES users (id) ON DELETE RESTRICT;
ALTER TABLE payments ADD CONSTRAINT fk_payments_confirmed_by FOREIGN KEY (confirmed_by) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE idempotency_keys ADD CONSTRAINT fk_idempotency_keys_user_id FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE;
ALTER TABLE payment_proofs ADD CONSTRAINT fk_payment_proofs_payment_id FOREIGN KEY (payment_id) REFERENCES payments (id) ON DELETE CASCADE;
ALTER TABLE payment_proofs ADD CONSTRAINT fk_payment_proofs_file_id FOREIGN KEY (file_id) REFERENCES files (id) ON DELETE RESTRICT;
ALTER TABLE payment_proofs ADD CONSTRAINT fk_payment_proofs_submitted_by FOREIGN KEY (submitted_by) REFERENCES users (id) ON DELETE RESTRICT;
ALTER TABLE payment_proofs ADD CONSTRAINT fk_payment_proofs_reviewed_by FOREIGN KEY (reviewed_by) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE refunds ADD CONSTRAINT fk_refunds_payment_id FOREIGN KEY (payment_id) REFERENCES payments (id) ON DELETE RESTRICT;
ALTER TABLE refunds ADD CONSTRAINT fk_refunds_requested_by FOREIGN KEY (requested_by) REFERENCES users (id) ON DELETE RESTRICT;
ALTER TABLE refunds ADD CONSTRAINT fk_refunds_approved_by FOREIGN KEY (approved_by) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE promo_redemptions ADD CONSTRAINT fk_promo_redemptions_promo_code_id FOREIGN KEY (promo_code_id) REFERENCES promo_codes (id) ON DELETE RESTRICT;
ALTER TABLE promo_redemptions ADD CONSTRAINT fk_promo_redemptions_invoice_id FOREIGN KEY (invoice_id) REFERENCES invoices (id) ON DELETE CASCADE;
ALTER TABLE promo_redemptions ADD CONSTRAINT fk_promo_redemptions_user_id FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE RESTRICT;
ALTER TABLE wallets ADD CONSTRAINT fk_wallets_organisation_id FOREIGN KEY (organisation_id) REFERENCES organisations (id) ON DELETE RESTRICT;
ALTER TABLE wallets ADD CONSTRAINT fk_wallets_user_id FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE RESTRICT;
ALTER TABLE wallet_transactions ADD CONSTRAINT fk_wallet_transactions_wallet_id FOREIGN KEY (wallet_id) REFERENCES wallets (id) ON DELETE RESTRICT;
ALTER TABLE wallet_transactions ADD CONSTRAINT fk_wallet_transactions_invoice_id FOREIGN KEY (invoice_id) REFERENCES invoices (id) ON DELETE SET NULL;
ALTER TABLE wallet_transactions ADD CONSTRAINT fk_wallet_transactions_payment_id FOREIGN KEY (payment_id) REFERENCES payments (id) ON DELETE SET NULL;
ALTER TABLE wallet_transactions ADD CONSTRAINT fk_wallet_transactions_project_id FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE SET NULL;
ALTER TABLE wallet_transactions ADD CONSTRAINT fk_wallet_transactions_created_by FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE linguist_payouts ADD CONSTRAINT fk_linguist_payouts_user_id FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE RESTRICT;
ALTER TABLE linguist_payouts ADD CONSTRAINT fk_linguist_payouts_payout_account_id FOREIGN KEY (payout_account_id) REFERENCES payout_accounts (id) ON DELETE SET NULL;
ALTER TABLE linguist_payouts ADD CONSTRAINT fk_linguist_payouts_approved_by FOREIGN KEY (approved_by) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE payout_items ADD CONSTRAINT fk_payout_items_payout_id FOREIGN KEY (payout_id) REFERENCES linguist_payouts (id) ON DELETE CASCADE;
ALTER TABLE payout_items ADD CONSTRAINT fk_payout_items_task_id FOREIGN KEY (task_id) REFERENCES tasks (id) ON DELETE RESTRICT;
ALTER TABLE conversations ADD CONSTRAINT fk_conversations_project_id FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE CASCADE;
ALTER TABLE conversations ADD CONSTRAINT fk_conversations_ticket_id FOREIGN KEY (ticket_id) REFERENCES support_tickets (id) ON DELETE CASCADE;
ALTER TABLE conversation_participants ADD CONSTRAINT fk_conversation_participants_conversation_id FOREIGN KEY (conversation_id) REFERENCES conversations (id) ON DELETE CASCADE;
ALTER TABLE conversation_participants ADD CONSTRAINT fk_conversation_participants_user_id FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE;
ALTER TABLE messages ADD CONSTRAINT fk_messages_conversation_id FOREIGN KEY (conversation_id) REFERENCES conversations (id) ON DELETE CASCADE;
ALTER TABLE messages ADD CONSTRAINT fk_messages_sender_id FOREIGN KEY (sender_id) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE messages ADD CONSTRAINT fk_messages_reply_to_id FOREIGN KEY (reply_to_id) REFERENCES messages (id) ON DELETE SET NULL;
ALTER TABLE message_attachments ADD CONSTRAINT fk_message_attachments_message_id FOREIGN KEY (message_id) REFERENCES messages (id) ON DELETE CASCADE;
ALTER TABLE message_attachments ADD CONSTRAINT fk_message_attachments_file_id FOREIGN KEY (file_id) REFERENCES files (id) ON DELETE RESTRICT;
ALTER TABLE support_tickets ADD CONSTRAINT fk_support_tickets_user_id FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE support_tickets ADD CONSTRAINT fk_support_tickets_organisation_id FOREIGN KEY (organisation_id) REFERENCES organisations (id) ON DELETE SET NULL;
ALTER TABLE support_tickets ADD CONSTRAINT fk_support_tickets_project_id FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE SET NULL;
ALTER TABLE support_tickets ADD CONSTRAINT fk_support_tickets_assigned_to FOREIGN KEY (assigned_to) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE enquiries ADD CONSTRAINT fk_enquiries_assigned_to FOREIGN KEY (assigned_to) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE enquiries ADD CONSTRAINT fk_enquiries_converted_project_id FOREIGN KEY (converted_project_id) REFERENCES projects (id) ON DELETE SET NULL;
ALTER TABLE notification_templates ADD CONSTRAINT fk_notification_templates_language_id FOREIGN KEY (language_id) REFERENCES languages (id) ON DELETE RESTRICT;
ALTER TABLE notification_template_history ADD CONSTRAINT fk_notification_template_history_template_id FOREIGN KEY (template_id) REFERENCES notification_templates (id) ON DELETE CASCADE;
ALTER TABLE notification_template_history ADD CONSTRAINT fk_notification_template_history_changed_by FOREIGN KEY (changed_by) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE notifications ADD CONSTRAINT fk_notifications_user_id FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE;
ALTER TABLE notification_deliveries ADD CONSTRAINT fk_notification_deliveries_notification_id FOREIGN KEY (notification_id) REFERENCES notifications (id) ON DELETE SET NULL;
ALTER TABLE notification_deliveries ADD CONSTRAINT fk_notification_deliveries_user_id FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE notification_deliveries ADD CONSTRAINT fk_notification_deliveries_template_id FOREIGN KEY (template_id) REFERENCES notification_templates (id) ON DELETE SET NULL;
ALTER TABLE notification_preferences ADD CONSTRAINT fk_notification_preferences_user_id FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE;
ALTER TABLE site_pages ADD CONSTRAINT fk_site_pages_updated_by FOREIGN KEY (updated_by) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE page_sections ADD CONSTRAINT fk_page_sections_page_id FOREIGN KEY (page_id) REFERENCES site_pages (id) ON DELETE CASCADE;
ALTER TABLE content_versions ADD CONSTRAINT fk_content_versions_created_by FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE portfolio_items ADD CONSTRAINT fk_portfolio_items_service_id FOREIGN KEY (service_id) REFERENCES services (id) ON DELETE SET NULL;
ALTER TABLE portfolio_items ADD CONSTRAINT fk_portfolio_items_cover_file_id FOREIGN KEY (cover_file_id) REFERENCES files (id) ON DELETE SET NULL;
ALTER TABLE portfolio_items ADD CONSTRAINT fk_portfolio_items_project_id FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE SET NULL;
ALTER TABLE portfolio_items ADD CONSTRAINT fk_portfolio_items_consent_record_id FOREIGN KEY (consent_record_id) REFERENCES consent_records (id) ON DELETE SET NULL;
ALTER TABLE portfolio_item_media ADD CONSTRAINT fk_portfolio_item_media_portfolio_item_id FOREIGN KEY (portfolio_item_id) REFERENCES portfolio_items (id) ON DELETE CASCADE;
ALTER TABLE portfolio_item_media ADD CONSTRAINT fk_portfolio_item_media_file_id FOREIGN KEY (file_id) REFERENCES files (id) ON DELETE RESTRICT;
ALTER TABLE partners ADD CONSTRAINT fk_partners_logo_file_id FOREIGN KEY (logo_file_id) REFERENCES files (id) ON DELETE SET NULL;
ALTER TABLE testimonials ADD CONSTRAINT fk_testimonials_avatar_file_id FOREIGN KEY (avatar_file_id) REFERENCES files (id) ON DELETE SET NULL;
ALTER TABLE testimonials ADD CONSTRAINT fk_testimonials_portfolio_item_id FOREIGN KEY (portfolio_item_id) REFERENCES portfolio_items (id) ON DELETE SET NULL;
ALTER TABLE testimonials ADD CONSTRAINT fk_testimonials_consent_record_id FOREIGN KEY (consent_record_id) REFERENCES consent_records (id) ON DELETE SET NULL;
ALTER TABLE blog_posts ADD CONSTRAINT fk_blog_posts_cover_file_id FOREIGN KEY (cover_file_id) REFERENCES files (id) ON DELETE SET NULL;
ALTER TABLE blog_posts ADD CONSTRAINT fk_blog_posts_author_id FOREIGN KEY (author_id) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE team_members ADD CONSTRAINT fk_team_members_user_id FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE team_members ADD CONSTRAINT fk_team_members_photo_file_id FOREIGN KEY (photo_file_id) REFERENCES files (id) ON DELETE SET NULL;
ALTER TABLE legal_documents ADD CONSTRAINT fk_legal_documents_content_file_id FOREIGN KEY (content_file_id) REFERENCES files (id) ON DELETE SET NULL;
ALTER TABLE consent_records ADD CONSTRAINT fk_consent_records_user_id FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE RESTRICT;
ALTER TABLE consent_records ADD CONSTRAINT fk_consent_records_project_id FOREIGN KEY (project_id) REFERENCES projects (id) ON DELETE SET NULL;
ALTER TABLE consent_records ADD CONSTRAINT fk_consent_records_document_id FOREIGN KEY (document_id) REFERENCES legal_documents (id) ON DELETE SET NULL;
ALTER TABLE data_requests ADD CONSTRAINT fk_data_requests_user_id FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE RESTRICT;
ALTER TABLE data_requests ADD CONSTRAINT fk_data_requests_handled_by FOREIGN KEY (handled_by) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE audit_logs ADD CONSTRAINT fk_audit_logs_actor_id FOREIGN KEY (actor_id) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE ai_datasets ADD CONSTRAINT fk_ai_datasets_language_id FOREIGN KEY (language_id) REFERENCES languages (id) ON DELETE RESTRICT;
ALTER TABLE ai_datasets ADD CONSTRAINT fk_ai_datasets_created_by FOREIGN KEY (created_by) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE ai_dataset_items ADD CONSTRAINT fk_ai_dataset_items_dataset_id FOREIGN KEY (dataset_id) REFERENCES ai_datasets (id) ON DELETE CASCADE;
ALTER TABLE ai_dataset_items ADD CONSTRAINT fk_ai_dataset_items_file_id FOREIGN KEY (file_id) REFERENCES files (id) ON DELETE RESTRICT;
ALTER TABLE ai_dataset_items ADD CONSTRAINT fk_ai_dataset_items_transcript_id FOREIGN KEY (transcript_id) REFERENCES transcripts (id) ON DELETE SET NULL;
ALTER TABLE ai_dataset_items ADD CONSTRAINT fk_ai_dataset_items_consent_record_id FOREIGN KEY (consent_record_id) REFERENCES consent_records (id) ON DELETE RESTRICT;
ALTER TABLE ai_dataset_items ADD CONSTRAINT fk_ai_dataset_items_language_id FOREIGN KEY (language_id) REFERENCES languages (id) ON DELETE RESTRICT;
ALTER TABLE ai_models ADD CONSTRAINT fk_ai_models_dataset_id FOREIGN KEY (dataset_id) REFERENCES ai_datasets (id) ON DELETE SET NULL;
ALTER TABLE ai_jobs ADD CONSTRAINT fk_ai_jobs_model_id FOREIGN KEY (model_id) REFERENCES ai_models (id) ON DELETE RESTRICT;
ALTER TABLE ai_jobs ADD CONSTRAINT fk_ai_jobs_service_request_id FOREIGN KEY (service_request_id) REFERENCES service_requests (id) ON DELETE SET NULL;
ALTER TABLE ai_jobs ADD CONSTRAINT fk_ai_jobs_input_file_id FOREIGN KEY (input_file_id) REFERENCES files (id) ON DELETE RESTRICT;
ALTER TABLE ai_jobs ADD CONSTRAINT fk_ai_jobs_output_transcript_id FOREIGN KEY (output_transcript_id) REFERENCES transcripts (id) ON DELETE SET NULL;
ALTER TABLE settings ADD CONSTRAINT fk_settings_updated_by FOREIGN KEY (updated_by) REFERENCES users (id) ON DELETE SET NULL;
ALTER TABLE saved_views ADD CONSTRAINT fk_saved_views_user_id FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE;
ALTER TABLE internal_notes ADD CONSTRAINT fk_internal_notes_author_id FOREIGN KEY (author_id) REFERENCES users (id) ON DELETE RESTRICT;
ALTER TABLE entity_tags ADD CONSTRAINT fk_entity_tags_tag_id FOREIGN KEY (tag_id) REFERENCES tags (id) ON DELETE CASCADE;

-- ---------------------------------------------------------------------------
-- TRIGGERS
-- ---------------------------------------------------------------------------
CREATE TRIGGER trg_users_updated BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_roles_updated BEFORE UPDATE ON roles FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_permissions_updated BEFORE UPDATE ON permissions FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_organisations_updated BEFORE UPDATE ON organisations FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_organisation_members_updated BEFORE UPDATE ON organisation_members FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_user_sessions_updated BEFORE UPDATE ON user_sessions FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_auth_tokens_updated BEFORE UPDATE ON auth_tokens FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_api_keys_updated BEFORE UPDATE ON api_keys FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_services_updated BEFORE UPDATE ON services FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_languages_updated BEFORE UPDATE ON languages FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_service_languages_updated BEFORE UPDATE ON service_languages FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_turnaround_options_updated BEFORE UPDATE ON turnaround_options FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_price_rules_updated BEFORE UPDATE ON price_rules FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_price_modifiers_updated BEFORE UPDATE ON price_modifiers FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_tax_rates_updated BEFORE UPDATE ON tax_rates FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_promo_codes_updated BEFORE UPDATE ON promo_codes FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_prepaid_bundles_updated BEFORE UPDATE ON prepaid_bundles FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_projects_updated BEFORE UPDATE ON projects FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_files_updated BEFORE UPDATE ON files FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_service_requests_updated BEFORE UPDATE ON service_requests FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_tasks_updated BEFORE UPDATE ON tasks FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_deliverables_updated BEFORE UPDATE ON deliverables FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_revision_requests_updated BEFORE UPDATE ON revision_requests FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_revision_comments_updated BEFORE UPDATE ON revision_comments FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_transcripts_updated BEFORE UPDATE ON transcripts FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_transcript_speakers_updated BEFORE UPDATE ON transcript_speakers FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_transcript_segments_updated BEFORE UPDATE ON transcript_segments FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_subtitle_tracks_updated BEFORE UPDATE ON subtitle_tracks FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_subtitle_cues_updated BEFORE UPDATE ON subtitle_cues FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_translation_units_updated BEFORE UPDATE ON translation_units FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_voice_lines_updated BEFORE UPDATE ON voice_lines FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_quality_reviews_updated BEFORE UPDATE ON quality_reviews FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_review_checklist_templates_updated BEFORE UPDATE ON review_checklist_templates FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_review_checklist_results_updated BEFORE UPDATE ON review_checklist_results FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_style_guides_updated BEFORE UPDATE ON style_guides FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_glossaries_updated BEFORE UPDATE ON glossaries FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_glossary_terms_updated BEFORE UPDATE ON glossary_terms FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_translation_memory_updated BEFORE UPDATE ON translation_memory FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_linguist_profiles_updated BEFORE UPDATE ON linguist_profiles FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_linguist_skills_updated BEFORE UPDATE ON linguist_skills FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_voice_artists_updated BEFORE UPDATE ON voice_artists FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_voice_samples_updated BEFORE UPDATE ON voice_samples FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_payout_accounts_updated BEFORE UPDATE ON payout_accounts FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_quotes_updated BEFORE UPDATE ON quotes FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_quote_items_updated BEFORE UPDATE ON quote_items FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_invoices_updated BEFORE UPDATE ON invoices FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_invoice_items_updated BEFORE UPDATE ON invoice_items FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_payments_updated BEFORE UPDATE ON payments FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_payment_proofs_updated BEFORE UPDATE ON payment_proofs FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_refunds_updated BEFORE UPDATE ON refunds FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_promo_redemptions_updated BEFORE UPDATE ON promo_redemptions FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_wallets_updated BEFORE UPDATE ON wallets FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_wallet_transactions_updated BEFORE UPDATE ON wallet_transactions FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_linguist_payouts_updated BEFORE UPDATE ON linguist_payouts FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_payout_items_updated BEFORE UPDATE ON payout_items FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_conversations_updated BEFORE UPDATE ON conversations FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_conversation_participants_updated BEFORE UPDATE ON conversation_participants FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_messages_updated BEFORE UPDATE ON messages FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_support_tickets_updated BEFORE UPDATE ON support_tickets FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_enquiries_updated BEFORE UPDATE ON enquiries FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_newsletter_subscribers_updated BEFORE UPDATE ON newsletter_subscribers FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_notification_templates_updated BEFORE UPDATE ON notification_templates FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_notifications_updated BEFORE UPDATE ON notifications FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_notification_deliveries_updated BEFORE UPDATE ON notification_deliveries FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_notification_preferences_updated BEFORE UPDATE ON notification_preferences FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_site_pages_updated BEFORE UPDATE ON site_pages FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_page_sections_updated BEFORE UPDATE ON page_sections FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_content_versions_updated BEFORE UPDATE ON content_versions FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_portfolio_items_updated BEFORE UPDATE ON portfolio_items FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_portfolio_item_media_updated BEFORE UPDATE ON portfolio_item_media FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_partners_updated BEFORE UPDATE ON partners FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_testimonials_updated BEFORE UPDATE ON testimonials FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_faqs_updated BEFORE UPDATE ON faqs FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_blog_posts_updated BEFORE UPDATE ON blog_posts FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_team_members_updated BEFORE UPDATE ON team_members FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_site_stats_updated BEFORE UPDATE ON site_stats FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_legal_documents_updated BEFORE UPDATE ON legal_documents FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_consent_records_updated BEFORE UPDATE ON consent_records FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_data_requests_updated BEFORE UPDATE ON data_requests FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_ai_datasets_updated BEFORE UPDATE ON ai_datasets FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_ai_dataset_items_updated BEFORE UPDATE ON ai_dataset_items FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_ai_models_updated BEFORE UPDATE ON ai_models FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_ai_jobs_updated BEFORE UPDATE ON ai_jobs FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_settings_updated BEFORE UPDATE ON settings FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_webhook_events_updated BEFORE UPDATE ON webhook_events FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_saved_views_updated BEFORE UPDATE ON saved_views FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_internal_notes_updated BEFORE UPDATE ON internal_notes FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_tags_updated BEFORE UPDATE ON tags FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER trg_audit_logs_no_update BEFORE UPDATE OR DELETE ON audit_logs FOR EACH ROW EXECUTE FUNCTION block_change();
CREATE TRIGGER trg_consent_no_delete BEFORE DELETE ON consent_records FOR EACH ROW EXECUTE FUNCTION block_change();

-- ---------------------------------------------------------------------------
-- VIEWS
-- ---------------------------------------------------------------------------
CREATE VIEW v_invoice_balances AS
SELECT i.id, i.reference, i.project_id, i.client_user_id, i.currency, i.total, i.amount_paid,
       i.total - i.amount_paid AS amount_due, i.status, i.due_at
FROM invoices i;

CREATE VIEW v_task_workload AS
SELECT t.assignee_id, count(*) FILTER (WHERE t.status IN ('queued','in_progress','returned')) AS open_tasks,
       count(*) FILTER (WHERE t.status IN ('queued','in_progress','returned') AND t.due_at < now()) AS overdue_tasks
FROM tasks t WHERE t.assignee_id IS NOT NULL GROUP BY t.assignee_id;

CREATE VIEW v_user_permissions AS
SELECT ur.user_id, p.code AS permission, rp.scope
FROM user_roles ur
JOIN role_permissions rp ON rp.role_id = ur.role_id
JOIN permissions p ON p.id = rp.permission_id
WHERE ur.expires_at IS NULL OR ur.expires_at > now();

-- ---------------------------------------------------------------------------
-- SEED DATA
-- ---------------------------------------------------------------------------
INSERT INTO roles (name, slug, description, is_system, applies_to, sort_order) VALUES
  ('Super Admin', 'super_admin', 'Full access including roles, settings and data export.', true, 'staff', 1),
  ('Admin', 'admin', 'Runs daily operations: users, requests, assignments, finance and content.', true, 'staff', 2),
  ('Moderator', 'moderator', 'Reviews quality and moderates content.', true, 'staff', 3),
  ('Officer', 'officer', 'Front-line operations: requests, quotes, assignments and client contact.', true, 'staff', 4),
  ('Linguist', 'linguist', 'Transcribers, translators, subtitlers, proofreaders and voice artists.', true, 'linguist', 5),
  ('Client', 'client', 'External customer. Access is limited to own or organisation records.', true, 'client', 6);

INSERT INTO permissions (code, module, action, is_sensitive) VALUES
  ('requests:view', 'requests', 'view', false),
  ('requests:create', 'requests', 'create', false),
  ('requests:edit', 'requests', 'edit', false),
  ('requests:assign', 'requests', 'assign', false),
  ('requests:change_status', 'requests', 'change_status', false),
  ('requests:delete', 'requests', 'delete', false),
  ('quotes:view', 'quotes', 'view', false),
  ('quotes:create', 'quotes', 'create', false),
  ('quotes:send', 'quotes', 'send', false),
  ('quotes:approve', 'quotes', 'approve', false),
  ('tasks:view', 'tasks', 'view', false),
  ('tasks:create', 'tasks', 'create', false),
  ('tasks:edit', 'tasks', 'edit', false),
  ('tasks:assign', 'tasks', 'assign', false),
  ('tasks:work', 'tasks', 'work', false),
  ('quality:view', 'quality', 'view', false),
  ('quality:review', 'quality', 'review', false),
  ('quality:approve', 'quality', 'approve', false),
  ('clients:view', 'clients', 'view', false),
  ('clients:create', 'clients', 'create', false),
  ('clients:edit', 'clients', 'edit', false),
  ('clients:delete', 'clients', 'delete', false),
  ('users:view', 'users', 'view', false),
  ('users:create', 'users', 'create', false),
  ('users:edit', 'users', 'edit', false),
  ('users:suspend', 'users', 'suspend', false),
  ('users:delete', 'users', 'delete', true),
  ('roles:view', 'roles', 'view', false),
  ('roles:manage', 'roles', 'manage', true),
  ('finance:view', 'finance', 'view', false),
  ('finance:confirm_payment', 'finance', 'confirm_payment', true),
  ('finance:refund', 'finance', 'refund', true),
  ('finance:payout', 'finance', 'payout', true),
  ('finance:export', 'finance', 'export', false),
  ('pricing:view', 'pricing', 'view', false),
  ('pricing:edit', 'pricing', 'edit', true),
  ('content:view', 'content', 'view', false),
  ('content:edit', 'content', 'edit', false),
  ('content:publish', 'content', 'publish', false),
  ('reports:view', 'reports', 'view', false),
  ('reports:export', 'reports', 'export', false),
  ('audit:view', 'audit', 'view', false),
  ('settings:view', 'settings', 'view', false),
  ('settings:edit', 'settings', 'edit', true),
  ('support:view', 'support', 'view', false),
  ('support:reply', 'support', 'reply', false),
  ('support:assign', 'support', 'assign', false),
  ('files:download', 'files', 'download', false),
  ('projects:view_all', 'projects', 'view_all', false);

INSERT INTO role_permissions (role_id, permission_id, scope)
SELECT r.id, p.id, 'all' FROM roles r, permissions p WHERE r.slug = 'super_admin' AND p.code IN ('requests:view', 'requests:create', 'requests:edit', 'requests:assign', 'requests:change_status', 'requests:delete', 'quotes:view', 'quotes:create', 'quotes:send', 'quotes:approve', 'tasks:view', 'tasks:create', 'tasks:edit', 'tasks:assign', 'tasks:work', 'quality:view', 'quality:review', 'quality:approve', 'clients:view', 'clients:create', 'clients:edit', 'clients:delete', 'users:view', 'users:create', 'users:edit', 'users:suspend', 'users:delete', 'roles:view', 'roles:manage', 'finance:view', 'finance:confirm_payment', 'finance:refund', 'finance:payout', 'finance:export', 'pricing:view', 'pricing:edit', 'content:view', 'content:edit', 'content:publish', 'reports:view', 'reports:export', 'audit:view', 'settings:view', 'settings:edit', 'support:view', 'support:reply', 'support:assign', 'files:download');
INSERT INTO role_permissions (role_id, permission_id, scope)
SELECT r.id, p.id, 'all' FROM roles r, permissions p WHERE r.slug = 'admin' AND p.code IN ('requests:view', 'requests:create', 'requests:edit', 'requests:assign', 'requests:change_status', 'requests:delete', 'quotes:view', 'quotes:create', 'quotes:send', 'quotes:approve', 'tasks:view', 'tasks:create', 'tasks:edit', 'tasks:assign', 'tasks:work', 'quality:view', 'quality:review', 'quality:approve', 'clients:view', 'clients:create', 'clients:edit', 'clients:delete', 'users:view', 'users:create', 'users:edit', 'users:suspend', 'users:delete', 'roles:view', 'finance:view', 'finance:confirm_payment', 'finance:refund', 'finance:payout', 'finance:export', 'pricing:view', 'pricing:edit', 'content:view', 'content:edit', 'content:publish', 'reports:view', 'reports:export', 'audit:view', 'settings:view', 'support:view', 'support:reply', 'support:assign', 'files:download');
INSERT INTO role_permissions (role_id, permission_id, scope)
SELECT r.id, p.id, 'all' FROM roles r, permissions p WHERE r.slug = 'moderator' AND p.code IN ('quality:view', 'quality:review', 'quality:approve', 'content:view', 'content:edit', 'content:publish', 'requests:view', 'tasks:view', 'tasks:work', 'clients:view', 'support:view', 'files:download');
INSERT INTO role_permissions (role_id, permission_id, scope)
SELECT r.id, p.id, 'all' FROM roles r, permissions p WHERE r.slug = 'officer' AND p.code IN ('requests:view', 'requests:create', 'requests:edit', 'requests:assign', 'requests:change_status', 'requests:delete', 'tasks:view', 'tasks:create', 'tasks:edit', 'tasks:assign', 'tasks:work', 'support:view', 'support:reply', 'support:assign', 'quotes:view', 'quotes:create', 'quotes:send', 'clients:view', 'clients:create', 'clients:edit', 'finance:view', 'files:download', 'quality:view');
INSERT INTO role_permissions (role_id, permission_id, scope)
SELECT r.id, p.id, 'team' FROM roles r, permissions p WHERE r.slug = 'officer' AND p.code IN ('users:view');
INSERT INTO role_permissions (role_id, permission_id, scope)
SELECT r.id, p.id, 'all' FROM roles r, permissions p WHERE r.slug IN ('super_admin', 'admin', 'moderator') AND p.code IN ('projects:view_all');
INSERT INTO role_permissions (role_id, permission_id, scope)
SELECT r.id, p.id, 'own' FROM roles r, permissions p WHERE r.slug = 'linguist' AND p.code IN ('requests:view', 'tasks:view', 'tasks:work', 'files:download');
INSERT INTO role_permissions (role_id, permission_id, scope)
SELECT r.id, p.id, 'org' FROM roles r, permissions p WHERE r.slug = 'client' AND p.code IN ('requests:view', 'requests:create', 'files:download');

INSERT INTO languages (code, name, native_name, sort_order) VALUES ('ny','Chichewa','Chichewa',1), ('en','English','English',2);
INSERT INTO languages (code, name, native_name, is_active, sort_order) VALUES ('tum','Tumbuka','Chitumbuka',false,3), ('yao','Yao','Chiyao',false,4), ('lom','Lomwe','Cilomwe',false,5), ('sen','Sena','Cisena',false,6);

INSERT INTO services (code, name, unit, sort_order, description) VALUES
  ('transcription','Transcription','audio_minute',1,'Audio and video converted to accurate, timed text.'),
  ('translation','Translation','word',2,'Chichewa and English translation.'),
  ('subtitling','Subtitling and captions','video_minute',3,'Time-coded subtitles and captions.'),
  ('voice_over','Voice-over','finished_minute',4,'Malawian-accent voice-over.');

INSERT INTO turnaround_options (code, name, hours, price_multiplier, is_default) VALUES
  ('standard','Standard (3 days)',72,1.000,true), ('rush','Rush (24 hours)',24,1.500,false), ('urgent','Urgent (same day)',8,2.000,false);

INSERT INTO price_modifiers (code, name, modifier_type, value, condition) VALUES
  ('difficult_audio','Difficult audio','percent',20,'{"difficulty":"difficult"}'),
  ('extra_speakers','Extra speakers (3 or more)','fixed_per_unit',0,'{"speakers_gt":2}'),
  ('timestamps_30s','Timestamps every 30 seconds','fixed_per_unit',0,'{"timestamps":"30s"}'),
  ('broadcast_licence','Voice-over broadcast licence','percent',30,'{"usage":"broadcast"}');

INSERT INTO settings (setting_key, value, category, description) VALUES
  ('business.name', '"[Brand]"', 'general', 'Business name shown on invoices and emails'),
  ('files.max_size_gb', '5', 'files', 'Maximum upload size per file'),
  ('files.retention_source_days', '90', 'files', 'Days to keep source media after completion'),
  ('files.retention_deliverable_days', '365', 'files', 'Days to keep deliverables'),
  ('revisions.free_window_days', '7', 'revisions', 'Free correction window after delivery'),
  ('currency.default', '"MWK"', 'general', 'Default currency');