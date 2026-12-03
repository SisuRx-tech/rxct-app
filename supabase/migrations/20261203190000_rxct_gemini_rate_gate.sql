create schema if not exists rxct_private;

create table if not exists rxct_private.gemini_rate_gate (
  gate_name text primary key,
  next_allowed_at timestamptz not null default '-infinity'
);

alter table rxct_private.gemini_rate_gate disable row level security;

insert into rxct_private.gemini_rate_gate (gate_name)
values ('project-global')
on conflict (gate_name) do nothing;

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
$function$;

revoke all on function public.rxct_reserve_gemini_slot() from public;
revoke all on function public.rxct_reserve_gemini_slot() from anon;
revoke all on function public.rxct_reserve_gemini_slot() from authenticated;
grant execute on function public.rxct_reserve_gemini_slot() to postgres;
grant execute on function public.rxct_reserve_gemini_slot() to service_role;
