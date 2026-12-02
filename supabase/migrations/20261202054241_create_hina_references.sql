/*
# HINA web references library

1. New Tables
- hina_references: pages HINA read from the internet and saved as her own reference material.
  - id (uuid, pk), url (text, unique), title (text), excerpt (text, short preview),
    content (text, readable page text, capped at 60k chars), query (text, search that led here),
    created_at (timestamptz)
  - search (tsvector, generated from title + content) with a GIN index for recall.

2. Security
- RLS enabled. Only the hina-agent server function (service role) writes rows, so the saved
  text is always what was actually fetched.
- The shared workspace (anon, authenticated) may read and delete references.
- No INSERT/UPDATE grants for anon/authenticated.

3. Notes
1. Single-tenant workspace, matching the existing cinema library tables.
*/

CREATE TABLE IF NOT EXISTS hina_references (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  url text NOT NULL UNIQUE CHECK (char_length(url) <= 2000),
  title text NOT NULL DEFAULT '' CHECK (char_length(title) <= 300),
  excerpt text NOT NULL DEFAULT '' CHECK (char_length(excerpt) <= 600),
  content text NOT NULL DEFAULT '' CHECK (char_length(content) <= 60000),
  query text NOT NULL DEFAULT '' CHECK (char_length(query) <= 300),
  created_at timestamptz NOT NULL DEFAULT now(),
  search tsvector GENERATED ALWAYS AS (to_tsvector('english', coalesce(title, '') || ' ' || coalesce(content, ''))) STORED
);

CREATE INDEX IF NOT EXISTS hina_references_search_idx ON hina_references USING gin (search);
CREATE INDEX IF NOT EXISTS hina_references_created_idx ON hina_references (created_at DESC);

ALTER TABLE hina_references ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON hina_references FROM anon, authenticated;
GRANT SELECT, DELETE ON hina_references TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON hina_references TO service_role;

DROP POLICY IF EXISTS "Shared workspace can read references" ON hina_references;
CREATE POLICY "Shared workspace can read references" ON hina_references FOR SELECT TO anon, authenticated USING (true);
DROP POLICY IF EXISTS "Shared workspace can remove references" ON hina_references;
CREATE POLICY "Shared workspace can remove references" ON hina_references FOR DELETE TO anon, authenticated USING (true);
DROP POLICY IF EXISTS "Server can save references" ON hina_references;
CREATE POLICY "Server can save references" ON hina_references FOR INSERT TO service_role WITH CHECK (true);
DROP POLICY IF EXISTS "Server can refresh references" ON hina_references;
CREATE POLICY "Server can refresh references" ON hina_references FOR UPDATE TO service_role USING (true) WITH CHECK (true);
