-- Table (rxct_private schema), reconstructed from the catalog:
-- gate_name text NOT NULL PRIMARY KEY
-- next_allowed_at timestamptz NOT NULL DEFAULT '-infinity'
-- RLS off. One seeded row: gate_name = 'project-global'.
-- Function execute grants: postgres and service_role only.

CREATE OR REPLACE FUNCTION public.rxct_reserve_gemini_slot()
 RETURNS TABLE(wait_ms integer, accepted boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
declare
  current_next timestamptz;
  scheduled_at timestamptz;
  delay_ms bigint;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext('rxct-gemini-project-global'));
  select g.next_allowed_at into current_next
  from rxct_private.gemini_rate_gate as g
  where g.gate_name = 'project-global'
  for update;

  scheduled_at := greatest(clock_timestamp(), current_next);
  delay_ms := greatest(0, ceil(extract(epoch from (scheduled_at - clock_timestamp())) * 1000)::bigint);

  if delay_ms > 45000 then
    return query select least(delay_ms, 2147483647)::integer, false;
    return;
  end if;

  update rxct_private.gemini_rate_gate
  set next_allowed_at = scheduled_at + interval '10.5 seconds'
  where gate_name = 'project-global';

  return query select least(delay_ms, 2147483647)::integer, true;
end;
$function$