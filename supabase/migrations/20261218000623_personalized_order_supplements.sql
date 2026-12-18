-- Group supplemental payments in their original personalized workspace.
-- The child order retains its own Stripe session and invoice identity.
alter table public.orders add column parent_order_id uuid references public.orders(id) on delete restrict;
alter table public.orders add constraint orders_parent_not_self check (parent_order_id is distinct from id);
create index orders_parent_order_id_idx on public.orders(parent_order_id) where parent_order_id is not null;

CREATE OR REPLACE FUNCTION public.admin_order_payment_totals_period(start_date date, end_date date)
 RETURNS TABLE(direct_received bigint, custom_received bigint, direct_pending bigint, custom_pending bigint)
 LANGUAGE sql
 STABLE
 SET search_path TO ''
AS $function$
  with eligible_orders as (
    select o.*, case when o.payment_status in ('paid','partially_refunded')
      then greatest(0,o.total_amount-coalesce((select sum(coalesce(p.refunded_amount,0))
        from public.payments p where p.order_id=o.id),0))
      else coalesce(o.manual_received_amount,0) end as received
    from public.orders o
    where not o.is_test and left(coalesce(o.stripe_checkout_session_id,''),8) <> 'cs_test_'
      and o.order_status <> 'cancelled' and o.payment_status <> 'refunded'
      and (o.order_status in ('confirmed','production','ready_to_ship','shipped','completed')
        or o.payment_status in ('paid','partially_refunded') or o.manual_received_amount > 0)
  ), standalone as (
    select 'order:' || o.id as record_id, o.id as order_id, null::uuid as project_id,
      o.total_amount, o.received, o.received as order_received, 0::bigint as project_received,
      o.paid_at as received_at,
      coalesce((select min(h.created_at) from public.order_status_history h
        where h.order_id=o.id and h.order_status='confirmed'),o.created_at) as confirmed_at,
      -- Preserve the existing classification of this legacy personalized order.
      (o.parent_order_id is not null or o.source='custom_quote' or o.id='66d06841-5c0b-4ab6-9261-f962d7cafe12') as custom
    from eligible_orders o where o.project_request_id is null
  ), projects as (
    select 'project:' || p.id as record_id, linked.id as order_id, p.id as project_id,
      coalesce(q.total_amount,linked.total_amount) as total_amount,
      coalesce(case when linked.payment_status in ('paid','partially_refunded') then linked.received end,
        greatest(coalesce(linked.received,0),coalesce(p.payment_received_amount,0))) as received,
      coalesce(linked.received,0) as order_received,
      coalesce(p.payment_received_amount,0)::bigint as project_received,
      linked.paid_at as received_at,
      coalesce(q.approved_at,linked.created_at,p.created_at) as confirmed_at, true as custom
    from public.project_requests p
    left join lateral (
      select o.id,o.total_amount,o.received,o.payment_status,o.paid_at,o.created_at
      from eligible_orders o where o.project_request_id=p.id
      order by o.paid_at desc nulls last,o.created_at desc limit 1
    ) linked on true
    left join lateral (
      select q.total_amount,q.status,q.approved_at from public.quotes q
      where q.project_request_id=p.id and q.status not in ('cancelled','expired')
      order by (q.status in ('approved','paid')) desc,q.version desc limit 1
    ) q on true
    where p.status <> 'declined' and coalesce(p.fulfillment_status::text,'') <> 'cancelled'
      and (linked.total_amount is not null or not exists (
        select 1 from public.orders o where o.project_request_id=p.id
      ) or p.payment_received_amount > 0)
      and (linked.total_amount is not null or p.payment_received_amount > 0 or q.status in ('approved','paid')
        or p.status in ('approved','paid','production','completed')
        or p.fulfillment_status::text in ('confirmed','production','ready_to_ship','shipped','completed'))
  ), combined as (
    select * from standalone union all select * from projects
  ), sources as (
    select record_id,'order'::text as kind,order_id as entity_id,
      order_received as received,received_at from combined where order_id is not null
    union all
    select record_id,'project',project_id,project_received,null::timestamptz
      from combined where project_id is not null
  ), audit_deltas as (
    select s.record_id,s.kind,a.id as event_id,a.created_at as received_at,
      case when s.kind='order'
        then coalesce((a.after_data->>'manual_received_amount')::bigint,0)
          - coalesce((a.before_data->>'manual_received_amount')::bigint,0)
        else coalesce((a.after_data->>'payment_received_amount')::bigint,0)
          - case when coalesce((a.before_data->>'payment_needs_confirmation')::boolean,false)
            then 0 else coalesce((a.before_data->>'payment_received_amount')::bigint,0) end
      end as amount
    from sources s join public.audit_log a on a.entity_id=s.entity_id
      and ((s.kind='order' and a.entity_type='order' and a.action='order.manual.payment_update')
        or (s.kind='project' and a.entity_type='project_request' and a.action='project.payment.update'))
  ), source_events as (
    select * from audit_deltas
    union all
    -- An older receipt without an individual date remains in the overall history.
    -- Do not infer a payment date from an order's creation or delivery.
    select s.record_id,s.kind,0::bigint,
      case when count(a.event_id)=0 then s.received_at end,
      s.received-coalesce(sum(a.amount),0)
    from sources s left join audit_deltas a on a.record_id=s.record_id and a.kind=s.kind
    group by s.record_id,s.kind,s.received,s.received_at
  ), running_balances as (
    select record_id,kind,event_id,received_at,
      coalesce(sum(amount) filter(where kind='order') over w,0) as order_balance,
      coalesce(sum(amount) filter(where kind='project') over w,0) as project_balance
    from source_events
    window w as (partition by record_id order by received_at nulls first,event_id,kind
      rows between unbounded preceding and current row)
  ), balances as (
    -- A project and its checkout describe the same money. Taking their greater
    -- balance counts the deposit once and only the remainder at settlement.
    select *,greatest(0,order_balance,project_balance) as balance from running_balances
  ), receipts as (
    select record_id,received_at,balance-coalesce(lag(balance) over (
      partition by record_id order by received_at nulls first,event_id,kind),0) as amount
    from balances
    union all
    -- Keep the current received total authoritative after a linked settlement.
    select record_id,received_at,received-greatest(0,order_received,project_received) from combined
  ), received_totals as (
    select coalesce(sum(r.amount) filter(where not c.custom),0)::bigint as direct_received,
      coalesce(sum(r.amount) filter(where c.custom),0)::bigint as custom_received
    from receipts r join combined c using(record_id)
    where (r.received_at at time zone 'Europe/Lisbon')::date between start_date and end_date
  ), pending_totals as (
    -- Pending balances retain their existing confirmation-period semantics.
    select coalesce(sum(greatest(0,total_amount-received)) filter(where not custom),0)::bigint as direct_pending,
      coalesce(sum(greatest(0,total_amount-received)) filter(where custom),0)::bigint as custom_pending
    from combined where (confirmed_at at time zone 'Europe/Lisbon')::date between start_date and end_date
  )
  select r.direct_received,r.custom_received,p.direct_pending,p.custom_pending
  from received_totals r cross join pending_totals p
  where public.is_admin();
$function$;
