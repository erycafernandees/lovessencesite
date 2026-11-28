create table public.invoice_settings (
  id boolean primary key default true check (id),
  model_approved_at timestamptz not null default now(),
  enabled_at timestamptz,
  auto_enabled boolean not null default false,
  production_series_id bigint,
  production_token_sha256 text check (production_token_sha256 ~ '^[a-f0-9]{64}$'),
  series_verified_at timestamptz,
  blocked_recipient_hashes text[] not null default '{}'
);

create table public.invoice_jobs (
  id uuid primary key default gen_random_uuid(),
  canonical_key text not null unique,
  entity_kind text not null check (entity_kind in ('order', 'project')),
  entity_id uuid not null,
  preview jsonb not null,
  snapshot_hash text not null,
  status text not null default 'queued' check (status in ('queued','processing','issued','sent','error','review')),
  provider_id bigint unique,
  document_number text,
  pdf_url text,
  email_provider_id text,
  email_sent_at timestamptz,
  first_email_attempt_at timestamptz,
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  lease_token uuid,
  lease_until timestamptz,
  last_error text,
  created_at timestamptz not null default now()
);
create index invoice_jobs_pending_idx on public.invoice_jobs(next_attempt_at) where status in ('queued','processing','issued','error');

alter table public.invoice_settings enable row level security;
alter table public.invoice_jobs enable row level security;
revoke all on public.invoice_settings, public.invoice_jobs from public, anon, authenticated;
grant select, insert, update on public.invoice_settings, public.invoice_jobs to service_role;

insert into public.invoice_settings(id) values (true);

create function public.claim_invoice_job(p_id uuid) returns jsonb
language plpgsql security invoker set search_path = '' as $$
declare job public.invoice_jobs;
begin
  update public.invoice_jobs
  set status='processing', attempts=attempts+1,
      lease_token=gen_random_uuid(), lease_until=now()+interval '5 minutes'
  where id=p_id and status in ('queued','processing','issued','error')
    and attempts < 5 and next_attempt_at <= now()
    and (lease_until is null or lease_until < now())
  returning * into job;
  if not found then return null; end if;
  return to_jsonb(job);
end;
$$;
revoke all on function public.claim_invoice_job(uuid) from public, anon, authenticated;
grant execute on function public.claim_invoice_job(uuid) to service_role;
