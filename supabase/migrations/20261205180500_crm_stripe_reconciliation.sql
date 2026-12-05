-- Private Stripe/CRM findings; reads use the existing MFA-protected CRM API.
create table public.crm_stripe_findings (
  event_key text primary key check (length(event_key) <= 200),
  order_id uuid,
  reference text,
  customer_name text,
  total_amount integer,
  stripe_amount integer,
  currency text,
  stripe_currency text,
  title text not null,
  diagnosis text not null,
  source_at timestamptz not null,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  resolved_at timestamptz,
  revision integer not null default 1
);
alter table public.crm_stripe_findings enable row level security;
revoke all on public.crm_stripe_findings from public, anon, authenticated;
grant select,insert,update on public.crm_stripe_findings to service_role;

create function public.crm_record_stripe_findings(p_findings jsonb, p_scan_start timestamptz, p_scan_end timestamptz, p_complete boolean)
returns void language plpgsql security invoker set search_path = '' as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(95581, 117);
  insert into public.crm_stripe_findings as f
    (event_key,order_id,reference,customer_name,total_amount,stripe_amount,currency,stripe_currency,title,diagnosis,source_at,first_seen_at,last_seen_at)
  select x.event_key,x.order_id,x.reference,x.customer_name,x.total_amount,x.stripe_amount,x.currency,x.stripe_currency,x.title,x.diagnosis,x.source_at,p_scan_end,p_scan_end
  from jsonb_to_recordset(p_findings) as x(event_key text,order_id uuid,reference text,customer_name text,total_amount integer,stripe_amount integer,currency text,stripe_currency text,title text,diagnosis text,source_at timestamptz)
  on conflict (event_key) do update set
    order_id=excluded.order_id, reference=excluded.reference, customer_name=excluded.customer_name,
    total_amount=excluded.total_amount, stripe_amount=excluded.stripe_amount, currency=excluded.currency, stripe_currency=excluded.stripe_currency,
    title=excluded.title, diagnosis=excluded.diagnosis, source_at=excluded.source_at, last_seen_at=excluded.last_seen_at,
    revision=f.revision + (f.resolved_at is not null or f.total_amount is distinct from excluded.total_amount or f.stripe_amount is distinct from excluded.stripe_amount)::int,
    resolved_at=null
  where f.last_seen_at <= excluded.last_seen_at and (f.resolved_at is null or f.resolved_at < excluded.last_seen_at);
  -- A finding that ages out without being rechecked remains open.
  if p_complete then
    update public.crm_stripe_findings f set resolved_at=p_scan_end, revision=revision+1
    where f.resolved_at is null and f.last_seen_at<p_scan_end
      and f.source_at>=p_scan_start and f.source_at<p_scan_end-interval '15 minutes'
      and not exists(select 1 from jsonb_array_elements(p_findings) x where x->>'event_key'=f.event_key);
  end if;
end;
$$;
revoke all on function public.crm_record_stripe_findings(jsonb,timestamptz,timestamptz,boolean) from public,anon,authenticated;
grant execute on function public.crm_record_stripe_findings(jsonb,timestamptz,timestamptz,boolean) to service_role;

alter function public.crm_notifications(uuid) rename to crm_standard_notifications;
create function public.crm_notifications(p_admin uuid)
returns jsonb language sql stable security invoker set search_path = '' as $$
with stripe as (
  select jsonb_build_object(
    'event_key', k.value, 'kind','stripe-reconciliation', 'id', o.id,
    'reference',coalesce(o.order_number,f.reference,'Sem encomenda no CRM'),
    'title',f.title,'detail',f.diagnosis,'customer_name',coalesce(o.customer_name,f.customer_name),
    'total_amount',f.total_amount,'stripe_amount',f.stripe_amount,'currency',f.currency,'stripe_currency',f.stripe_currency,
    'resolution',case when f.resolved_at is null then 'open' else 'resolved' end,
    'is_read',r.read_at is not null,'created_at',f.last_seen_at
  ) item,
  case when f.resolved_at is null then 0 else 2 end priority,
  coalesce(f.resolved_at,f.last_seen_at) item_at
  from public.crm_stripe_findings f
  left join public.orders o on o.id=f.order_id and not o.is_test
  cross join lateral (select 'stripe:' || f.event_key || ':' || f.revision as value) k
  left join public.admin_notification_reads r on r.admin_id=p_admin and r.event_key=k.value
  where f.resolved_at is null or f.resolved_at>now()-interval '30 days'
), combined as (
  select s.item,s.priority,s.item_at from stripe s
  union all
  select item,1,null::timestamptz from jsonb_array_elements(public.crm_standard_notifications(p_admin)->'data') item
)
select jsonb_build_object('data',coalesce(jsonb_agg(item order by priority,(item->>'is_read')::boolean,item_at desc nulls last), '[]'::jsonb),
  'unread',count(*) filter(where not (item->>'is_read')::boolean))
from combined;
$$;
revoke all on function public.crm_notifications(uuid) from public,anon,authenticated;
grant execute on function public.crm_notifications(uuid) to service_role;
