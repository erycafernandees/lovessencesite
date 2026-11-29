-- Transactional fixtures: no emails, no provider calls, no records retained.
begin;
do $$
declare
  admin_id uuid;
  fixture uuid;
  test_day date := (now() at time zone 'Europe/Lisbon')::date;
  alerts jsonb;
  event text;
  n integer;
begin
  select user_id into strict admin_id from public.admin_users where active limit 1;
  for n in 1..30 loop
    insert into public.orders(order_number,source,order_status,payment_status,payment_provider,
      access_token_hash,total_amount,subtotal_amount,customer_name,customer_phone,customer_nif,
      expected_delivery_date,is_test,paid_at,manual_received_amount)
    values ('CRM-ROLLBACK-' || n,'catalog','confirmed','paid','manual','fixture-only',100,100,
      'CRM Rollback Fixture','+351 912 345 678','999999990',
      test_day + case when n=1 then 7 when n=2 then 3 when n=3 then 1 else -1 end,
      false,now(),100) returning id into fixture;
  end loop;
  if (public.crm_search('CRM-ROLLBACK-',40)->>'count')::int<>30 then raise exception 'Global search truncated history'; end if;
  if (public.crm_search('351912345678',40)->>'count')::int<>30 then raise exception 'Phone normalization failed'; end if;
  alerts := public.crm_notifications(admin_id)->'data';
  if (select count(*) from jsonb_array_elements(alerts) a where a->>'reference' like 'CRM-ROLLBACK-%' and a->>'event_key' like 'delivery:%')<>30 then
    raise exception 'Delivery alerts missing';
  end if;
  if not exists(select 1 from jsonb_array_elements(alerts) a where a->>'reference'='CRM-ROLLBACK-1' and a->>'event_key' like '%:7')
    or not exists(select 1 from jsonb_array_elements(alerts) a where a->>'reference'='CRM-ROLLBACK-2' and a->>'event_key' like '%:3')
    or not exists(select 1 from jsonb_array_elements(alerts) a where a->>'reference'='CRM-ROLLBACK-3' and a->>'event_key' like '%:1')
    or not exists(select 1 from jsonb_array_elements(alerts) a where a->>'reference'='CRM-ROLLBACK-4' and a->>'title'='Entrega em atraso') then
    raise exception 'Delivery milestones failed';
  end if;
  select a->>'event_key' into event from jsonb_array_elements(alerts) a where a->>'reference'='CRM-ROLLBACK-1' and a->>'event_key' like 'delivery:%';
  insert into public.admin_notification_reads(admin_id,event_key) values(admin_id,event);
  if not exists(select 1 from jsonb_array_elements(public.crm_notifications(admin_id)->'data') a where a->>'event_key'=event and (a->>'is_read')::boolean) then raise exception 'Read state not persisted'; end if;
  if exists(select 1 from jsonb_array_elements(public.crm_notifications(gen_random_uuid())->'data') a where a->>'event_key'=event and (a->>'is_read')::boolean) then raise exception 'Read state crossed accounts'; end if;
  update public.orders set is_test=true where order_number='CRM-ROLLBACK-1';
  update public.orders set order_status='cancelled' where order_number='CRM-ROLLBACK-2';
  update public.orders set payment_provider='stripe',payment_status='unpaid',paid_at=null where order_number='CRM-ROLLBACK-3';
  alerts := public.crm_notifications(admin_id)->'data';
  if exists(select 1 from jsonb_array_elements(alerts) a where a->>'reference' in ('CRM-ROLLBACK-1','CRM-ROLLBACK-2','CRM-ROLLBACK-3')) then raise exception 'Ineligible records generated alerts'; end if;
  if (public.crm_search('CRM-ROLLBACK-3',40)->>'count')::int<>1 then raise exception 'Unfinished checkout leaked into search'; end if;
  if has_function_privilege('anon','public.crm_search(text,integer)','execute')
    or has_function_privilege('authenticated','public.crm_notifications(uuid)','execute')
    or has_table_privilege('anon','public.admin_notification_reads','select') then raise exception 'Private CRM API exposed'; end if;
end $$;
rollback;
