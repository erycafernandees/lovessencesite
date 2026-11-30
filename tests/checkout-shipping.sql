-- Run only in the isolated CI database. All fixture rows roll back.
\set ON_ERROR_STOP on
begin;
create function pg_temp.assert_shipping(ok boolean, message text) returns void
language plpgsql as $$ begin if ok is distinct from true then raise exception '%', message; end if; end $$;
insert into public.orders(id,order_number,access_token_hash,payment_provider,subtotal_amount,discount_amount,shipping_amount,total_amount,stripe_checkout_session_id)
values('00000000-0000-4000-8000-000000000901','SHIPPING-CI-901','test-only','stripe',2000,100,590,2490,'cs_shipping_901');
do $$
declare
 s jsonb := '{"id":"cs_shipping_901","mode":"payment","status":"complete","payment_status":"paid","currency":"eur","amount_subtotal":1900,"amount_total":2300,"total_details":{"amount_discount":190,"amount_tax":0,"amount_shipping":590},"metadata":{"order_id":"00000000-0000-4000-8000-000000000901","shipping_pricing":"separate"}}';
 p jsonb := '{"payment_intent_id":"pi_shipping_901","charge_id":"ch_shipping_901","refunded_amount":0,"fee":0,"net":2300}';
 bad jsonb;
 accepted boolean;
 shipping integer;
begin
 foreach shipping in array array[0,531,600,-1] loop
  bad := jsonb_set(jsonb_set(s,'{total_details,amount_shipping}',to_jsonb(shipping)),'{amount_total}',to_jsonb(1710+shipping));
  accepted := false;
  begin perform public.finalize_stripe_checkout(bad,p,null); accepted := true;
  exception when others then null; end;
  perform pg_temp.assert_shipping(not accepted,'Incorrect shipping charge accepted');
 end loop;
 perform public.finalize_stripe_checkout(s,p,null);
 perform pg_temp.assert_shipping((select total_amount=2300 and discount_amount=290 and shipping_amount=590 and payment_status='paid' from public.orders where id='00000000-0000-4000-8000-000000000901'),'Coupon discounted shipping or wrong totals were recorded');
 perform public.finalize_stripe_checkout(s,p,null);
 perform pg_temp.assert_shipping((select count(*)=1 from public.payments where order_id='00000000-0000-4000-8000-000000000901'),'Duplicate payment on retry');
end $$;
insert into public.orders(id,order_number,access_token_hash,payment_provider,subtotal_amount,discount_amount,shipping_amount,total_amount,stripe_checkout_session_id)
values('00000000-0000-4000-8000-000000000902','SHIPPING-CI-902','test-only','stripe',2000,0,590,2590,'cs_shipping_902');
select public.finalize_stripe_checkout(
 '{"id":"cs_shipping_902","mode":"payment","status":"complete","payment_status":"paid","currency":"eur","amount_subtotal":2000,"amount_total":590,"total_details":{"amount_discount":2000,"amount_tax":0,"amount_shipping":590},"metadata":{"order_id":"00000000-0000-4000-8000-000000000902","shipping_pricing":"separate"}}',
 '{"payment_intent_id":"pi_shipping_902","charge_id":"ch_shipping_902","refunded_amount":0,"fee":0,"net":590}',null);
select pg_temp.assert_shipping((select shipping_amount=590 and total_amount=590 and discount_amount=2000 from public.orders where id='00000000-0000-4000-8000-000000000902'),'100 percent coupon must keep the delivery charge');
rollback;
