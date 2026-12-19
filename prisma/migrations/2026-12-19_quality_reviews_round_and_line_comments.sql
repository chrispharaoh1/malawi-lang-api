-- Prompt B6 (2026-12-19). Applied by hand to existing databases; docs/schema.sql already
-- contains these changes for new databases (npm run db:test:setup).
--
--   quality_reviews.round (smallint): the submission round the decision was made on.
--   quality_reviews.line_comments (jsonb): the reviewer's line comments,
--     [{ target_type: "segment" | "cue", target_id, text }].
--
-- Both were kept until now inside the comments text as JSON
-- ({ format: "review.v1", round, reason, comments }); rows written that way are backfilled.
-- comments keeps that JSON (with the reason), so older code still reads it.
-- Additive only: no column is dropped or renamed. Safe to run twice.

BEGIN;

ALTER TABLE quality_reviews ADD COLUMN IF NOT EXISTS round smallint;
ALTER TABLE quality_reviews ADD COLUMN IF NOT EXISTS line_comments jsonb NOT NULL DEFAULT '[]';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_quality_reviews_round') THEN
    ALTER TABLE quality_reviews ADD CONSTRAINT ck_quality_reviews_round
      CHECK (round IS NULL OR round >= 0);
  END IF;
END $$;

-- Backfill from the JSON in comments; a row that does not parse is left as it is.
DO $$
DECLARE
  r record;
  doc jsonb;
BEGIN
  FOR r IN
    SELECT id, comments FROM quality_reviews
    WHERE round IS NULL AND comments LIKE '{%"format":"review.v1"%'
  LOOP
    BEGIN
      doc := r.comments::jsonb;
      UPDATE quality_reviews
        SET round = CASE WHEN jsonb_typeof(doc->'round') = 'number'
                         THEN (doc->>'round')::smallint END,
            line_comments = CASE WHEN jsonb_typeof(doc->'comments') = 'array'
                                 THEN doc->'comments' ELSE '[]'::jsonb END
        WHERE id = r.id;
    EXCEPTION WHEN others THEN
      RAISE NOTICE 'quality_reviews %: comments not readable, left as it is', r.id;
    END;
  END LOOP;
END $$;

COMMIT;
