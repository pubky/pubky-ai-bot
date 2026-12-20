-- Earlier installations added these from Store at boot or on the first reply.
-- Preserve existing columns and debug data when upgrading those databases.
ALTER TABLE public.handled_mentions ADD COLUMN IF NOT EXISTS bot_id TEXT;

CREATE TABLE IF NOT EXISTS public.debug_state (
  id INTEGER PRIMARY KEY DEFAULT 1,
  ancestors JSONB NOT NULL DEFAULT '[]'::jsonb
);

-- Allow the reasoning worker to write the Scout switch without granting
-- access to the reply, maintenance or global switches.
CREATE VIEW public.scout_switch AS
  SELECT name, on_flag, updated_at FROM public.switches WHERE name = 'scout'
  WITH CASCADED CHECK OPTION;
