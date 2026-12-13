-- Stage C4 / Rollback Step 3: Restore exact pre-maintenance switches and
-- kill_switch state from public.maintenance_switch_snapshot.
--
-- Serialized with maintenance-pause-drain.sql and
-- maintenance-global-pause.sql via pg_advisory_xact_lock(2026121001).
-- Fails closed if the snapshot row is absent rather than blindly clearing
-- switches that were intentionally enabled before maintenance.
--
-- Usage:
--   psql "$JEB_DATABASE_URL" -v ON_ERROR_STOP=1 -f ops/sql/maintenance-restore-switches.sql

BEGIN;

SELECT pg_advisory_xact_lock(2026121001);

DO $$
DECLARE
  snap RECORD;
BEGIN
  SELECT kill_switch_disabled, switch_flags
    INTO snap
    FROM public.maintenance_switch_snapshot
   WHERE id = 1
     FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'maintenance_switch_snapshot row missing; refusing to blindly clear switches';
  END IF;

  DELETE FROM public.switches s
   WHERE NOT (snap.switch_flags ? s.name);

  INSERT INTO public.switches (name, on_flag, updated_at)
  SELECT key, (value)::boolean, now()
    FROM jsonb_each_text(snap.switch_flags)
  ON CONFLICT (name) DO UPDATE
    SET on_flag = EXCLUDED.on_flag,
        updated_at = now();

  UPDATE public.kill_switch
     SET disabled = snap.kill_switch_disabled
   WHERE id = 1;

  DELETE FROM public.maintenance_switch_snapshot WHERE id = 1;
END $$;

SELECT name, on_flag FROM public.switches ORDER BY name;
SELECT id, disabled FROM public.kill_switch WHERE id = 1;

COMMIT;
