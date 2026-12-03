create schema if not exists rxct_private;

create table if not exists rxct_private.document_classification_cache (
  content_hash text not null,
  cache_version text not null,
  classification jsonb not null,
  model text not null,
  created_at timestamptz not null default now(),
  primary key (content_hash, cache_version),
  constraint document_classification_cache_hash_format
    check (content_hash ~ '^[a-f0-9]{64}$'),
  constraint document_classification_cache_classification_object
    check (jsonb_typeof(classification) = 'object')
);

alter table rxct_private.document_classification_cache enable row level security;
revoke all on table rxct_private.document_classification_cache from public, anon, authenticated, service_role;

create or replace function public.rxct_get_document_classification_cache(
  p_hashes text[],
  p_cache_version text
)
returns table(content_hash text, classification jsonb, model text, created_at timestamptz)
language sql
security definer
set search_path = ''
as $function$
  select c.content_hash, c.classification, c.model, c.created_at
  from rxct_private.document_classification_cache c
  where c.cache_version = p_cache_version
    and c.content_hash = any(coalesce(p_hashes, array[]::text[]));
$function$;

create or replace function public.rxct_upsert_document_classification_cache(p_rows jsonb)
returns integer
language plpgsql
security definer
set search_path = ''
as $function$
declare
  affected integer := 0;
begin
  insert into rxct_private.document_classification_cache
    (content_hash, cache_version, classification, model)
  select
    row_item.content_hash,
    row_item.cache_version,
    row_item.classification,
    row_item.model
  from jsonb_to_recordset(coalesce(p_rows, '[]'::jsonb)) as row_item(
    content_hash text,
    cache_version text,
    classification jsonb,
    model text
  )
  where row_item.content_hash ~ '^[a-f0-9]{64}$'
    and row_item.cache_version is not null
    and jsonb_typeof(row_item.classification) = 'object'
    and row_item.model is not null
  on conflict (content_hash, cache_version) do update
    set classification = excluded.classification,
        model = excluded.model;
  get diagnostics affected = row_count;
  return affected;
end;
$function$;

revoke all on function public.rxct_get_document_classification_cache(text[], text) from public, anon, authenticated;
revoke all on function public.rxct_upsert_document_classification_cache(jsonb) from public, anon, authenticated;
grant execute on function public.rxct_get_document_classification_cache(text[], text) to service_role;
grant execute on function public.rxct_upsert_document_classification_cache(jsonb) to service_role;
