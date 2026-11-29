-- Private CRM data: only the authenticated, MFA-protected Edge API calls these RPCs.
create table public.admin_notification_reads (
  admin_id uuid not null references public.admin_users(user_id) on delete cascade,
  event_key text not null check (length(event_key) between 1 and 240),
  read_at timestamptz not null default now(),
  primary key (admin_id,event_key)
);
alter table public.admin_notification_reads enable row level security;
revoke all on public.admin_notification_reads from public,anon,authenticated;
grant all on public.admin_notification_reads to service_role;

create function public.crm_search(p_query text, p_limit integer default 40)
returns jsonb language sql stable security invoker set search_path = '' as $$
with term as (select lower(trim(left(p_query,160))) q),
records as (
  select 'order'::text kind,o.id::text id,o.order_number reference,o.customer_name name,
    o.customer_email email,o.customer_phone phone,o.customer_nif nif,o.created_at,
    concat_ws(' ',o.order_number,o.customer_name,o.customer_email,o.customer_phone,o.customer_nif) haystack
  from public.orders o
  where not o.is_test and coalesce(o.stripe_checkout_session_id,'') not like 'cs_test_%'
    and (o.payment_provider <> 'stripe' or o.payment_status in ('paid','partially_refunded','refunded') or o.paid_at is not null)
  union all
  select 'project',p.id::text,p.project_number,p.customer_name,p.customer_email,p.customer_phone,p.customer_nif,p.created_at,
    concat_ws(' ',p.project_number,p.customer_name,p.customer_email,p.customer_phone,p.customer_nif)
  from public.project_requests p
  union all
  select 'quote',p.id::text,p.project_number || ' · Orçamento v' || q.version,p.customer_name,p.customer_email,p.customer_phone,p.customer_nif,q.created_at,
    concat_ws(' ',q.id,p.project_number,'Orçamento v' || q.version,p.customer_name,p.customer_email,p.customer_phone,p.customer_nif)
  from public.quotes q join public.project_requests p on p.id=q.project_request_id
  union all
  select case when j.entity_kind='project' then 'project' else 'order' end,j.entity_id::text,j.document_number,
    j.preview #>> '{customer,name}',j.preview #>> '{email,to}',coalesce(o.customer_phone,p.customer_phone),j.preview #>> '{customer,nif}',j.created_at,
    concat_ws(' ',j.document_number,j.preview->>'reference',j.preview #>> '{customer,name}',j.preview #>> '{email,to}',coalesce(o.customer_phone,p.customer_phone),j.preview #>> '{customer,nif}')
  from public.invoice_jobs j left join public.orders o on j.entity_kind='order' and o.id=j.entity_id
    left join public.project_requests p on j.entity_kind='project' and p.id=j.entity_id
  where j.provider_id is not null and not coalesce(o.is_test,false)
), matches as (
  select r.*,count(*) over() total from records r cross join term t
  where length(t.q)>=2 and (strpos(lower(r.haystack),t.q)>0 or
    (regexp_replace(t.q,'[^0-9]','','g') ~ '^[0-9]{4,}$' and t.q ~ '^[+0-9 ()/-]+$'
      and strpos(regexp_replace(coalesce(r.phone,'') || ' ' || coalesce(r.nif,''),'[^0-9]','','g'),regexp_replace(t.q,'[^0-9]','','g'))>0))
  order by r.created_at desc,r.kind,r.id limit least(greatest(p_limit,1),100)
)
select jsonb_build_object('data',coalesce(jsonb_agg(to_jsonb(matches)-'haystack'-'total'),'[]'::jsonb),'count',coalesce(max(total),0)) from matches;
$$;
revoke all on function public.crm_search(text,integer) from public,anon,authenticated;
grant execute on function public.crm_search(text,integer) to service_role;

create function public.crm_notifications(p_admin uuid)
returns jsonb language sql stable security invoker set search_path = '' as $$
with today as (select (now() at time zone 'Europe/Lisbon')::date as today_date),
entities as (
  select 'order'::text kind,o.id,o.order_number reference,o.customer_name,
    o.order_status::text state,o.payment_status::text payment,o.total_amount,
    coalesce(o.expected_delivery_date,(o.delivery_meeting_at at time zone 'Europe/Lisbon')::date) deadline,
    o.delivery_tracking_status tracking,o.delivery_tracking_code tracking_code,o.created_at,
    coalesce('project:' || o.project_request_id::text,'order:' || o.id::text) canonical
  from public.orders o where not o.is_test and coalesce(o.stripe_checkout_session_id,'') not like 'cs_test_%'
    and o.project_request_id is null
    and (o.payment_provider <> 'stripe' or o.payment_status in ('paid','partially_refunded','refunded') or o.paid_at is not null)
  union all
  select 'project',p.id,p.project_number,p.customer_name,p.fulfillment_status,
    case when exists(select 1 from public.orders o where o.project_request_id=p.id and not o.is_test and o.payment_status='paid')
      or (not p.payment_needs_confirmation and p.payment_received_amount>0 and p.payment_received_amount>=q.total_amount) then 'paid' else 'unpaid' end,
    q.total_amount,coalesce((p.delivery_meeting_at at time zone 'Europe/Lisbon')::date,p.event_date),
    p.delivery_tracking_status,p.delivery_tracking_code,p.created_at,'project:' || p.id::text
  from public.project_requests p
  left join lateral (select total_amount from public.quotes where project_request_id=p.id and status not in ('cancelled','expired') order by version desc limit 1) q on true
), alerts as (
  select 'delivery:' || e.kind || ':' || e.id || ':' || e.deadline || ':' ||
      case when e.deadline<t.today_date then 'late' when e.deadline-t.today_date<=1 then '1' when e.deadline-t.today_date<=3 then '3' else '7' end event_key,
    e.kind,e.id::text id,e.reference,
    case when e.deadline<t.today_date then 'Entrega em atraso' when e.deadline=t.today_date then 'Entrega hoje' else 'Entrega em ' || (e.deadline-t.today_date) || ' dia(s)' end title,
    coalesce(e.customer_name,'') || ' · ' || to_char(e.deadline,'DD/MM/YYYY') detail,
    case when e.deadline<t.today_date then 1 when e.deadline-t.today_date<=1 then 2 else 3 end priority,e.created_at
  from entities e cross join today t where e.state not in ('draft','cancelled','completed') and e.deadline<=t.today_date+7
  union all
  select 'payment:' || e.kind || ':' || e.id,e.kind,e.id::text,e.reference,'Pagamento pendente',coalesce(e.customer_name,''),3,e.created_at
  from entities e where e.payment='unpaid' and e.total_amount>0 and e.state in ('confirmed','review','awaiting_details','production','ready_to_ship','shipped')
  union all
  select 'invoice:' || e.kind || ':' || e.id,e.kind,e.id::text,e.reference,'Fatura por emitir',coalesce(e.customer_name,''),2,e.created_at
  from entities e where e.payment='paid' and e.state<>'cancelled'
    and not exists(select 1 from public.invoice_jobs j where j.canonical_key=e.canonical and j.provider_id is not null)
  union all
  select 'invoice-review:' || j.id,j.entity_kind,j.entity_id::text,j.preview->>'reference','Faturação precisa de atenção',coalesce(j.last_error,'Verifica a fatura no CRM.'),1,j.created_at
  from public.invoice_jobs j where j.status in ('error','review')
  union all
  select 'ctt:' || e.kind || ':' || e.id || ':' || coalesce(e.tracking_code,'') || ':' || coalesce(e.tracking,''),e.kind,e.id::text,e.reference,'Anomalia no envio CTT',coalesce(e.tracking,''),1,e.created_at
  from entities e where e.state not in ('completed','cancelled') and lower(coalesce(e.tracking,'')) in ('exception','failedattempt','expired','error','exception_return','delivery_failed')
  union all
  select 'ctt-register:' || c.kind || ':' || c.entity_id || ':' || c.tracking_code,c.kind,c.entity_id::text,e.reference,'Rastreio CTT por confirmar','Não foi possível registar o envio.',2,c.updated_at
  from public.ctt_tracking_registration c join entities e on e.kind=c.kind and e.id=c.entity_id
  where c.registration_state in ('error','failed') and e.state not in ('completed','cancelled')
  union all
  select 'quote:' || q.id,'quote',p.id::text,p.project_number,'Orçamento sem resposta','Enviado há mais de 3 dias.',3,q.created_at
  from public.quotes q join public.project_requests p on p.id=q.project_request_id
  where q.status='sent' and q.updated_at<now()-interval '3 days' and (q.valid_until is null or q.valid_until>=(now() at time zone 'Europe/Lisbon')::date)
    and p.fulfillment_status not in ('cancelled','completed')
  union all
  select 'review:' || r.id,'reviews',r.id::text,r.public_name,'Avaliação por aprovar','Nova avaliação de cliente.',3,r.created_at
  from public.customer_reviews r where r.status='pending'
  union all
  select 'checkout:' || s.id,'checkout-errors',s.id::text,'Checkout','Falha no checkout',coalesce(s.error_message,'Verifica a falha nas definições.'),2,s.created_at
  from public.site_error_events s where s.category='checkout' and s.resolved_at is null
), result as (
  select a.*,r.read_at is not null is_read from alerts a
  left join public.admin_notification_reads r on r.admin_id=p_admin and r.event_key=a.event_key
  order by (r.read_at is not null),a.priority,a.created_at desc,a.event_key
)
select jsonb_build_object('data',coalesce(jsonb_agg(to_jsonb(result)),'[]'::jsonb),'unread',count(*) filter(where not is_read)) from result;
$$;
revoke all on function public.crm_notifications(uuid) from public,anon,authenticated;
grant execute on function public.crm_notifications(uuid) to service_role;

create function public.crm_invoice_candidates(p_since timestamptz)
returns table(kind text,id uuid) language sql stable security invoker set search_path = '' as $$
  select 'order'::text,o.id from public.orders o
  where not o.is_test and o.payment_status='paid' and o.order_status<>'cancelled' and o.paid_at>=p_since
    and (o.payment_provider='manual' or (o.payment_provider='stripe' and o.stripe_checkout_session_id like 'cs_live_%'))
    and not exists(select 1 from public.invoice_jobs j where j.canonical_key=coalesce('project:' || o.project_request_id::text,'order:' || o.id::text))
  union all
  select 'project',p.id from public.project_requests p
  where p.status='paid' and not p.payment_needs_confirmation and p.fulfillment_status<>'cancelled'
    and exists(select 1 from public.audit_log a where a.entity_id=p.id and a.action='project.payment.update' and a.created_at>=p_since)
    and not exists(select 1 from public.orders o where o.project_request_id=p.id)
    and not exists(select 1 from public.invoice_jobs j where j.canonical_key='project:' || p.id::text)
  limit 50;
$$;
revoke all on function public.crm_invoice_candidates(timestamptz) from public,anon,authenticated;
grant execute on function public.crm_invoice_candidates(timestamptz) to service_role;
