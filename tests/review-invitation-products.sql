-- Regression checks run inside a rolled-back transaction. Requires representative order fixtures.
begin;

create temporary table review_rows_before on commit drop as select * from public.customer_reviews;
create temporary table invitation_rows_before on commit drop as
select id, to_jsonb(i) - array['product_name','product_image_url','shared_products'] as preserved from public.review_invitations i;

do $test$
declare
  source_id uuid;
  fixture public.review_invitations;
  saved jsonb;
  checked integer := 0;
begin
  -- New invitations receive order articles before the insert returns.
  for source_id in
    select i.order_id from public.review_invitations i
    where i.order_id is not null and exists (select 1 from public.order_items oi where oi.order_id=i.order_id)
  loop
    update public.review_invitations set order_id=null where order_id=source_id;
    insert into public.review_invitations(customer_name,token_hash,order_id)
    values ('Rollback association test',md5(gen_random_uuid()::text),source_id)
    returning * into fixture;
    if fixture.product_name is null then raise exception 'Missing article on new invitation'; end if;
    if fixture.product_name ilike 'Portes%' or fixture.shared_products::text ilike '%Portes de Envio%' then
      raise exception 'Shipping became a review article';
    end if;
    saved := to_jsonb(fixture);
    update public.review_invitations set order_id=order_id where id=fixture.id returning * into fixture;
    if to_jsonb(fixture) <> saved then raise exception 'Association is not idempotent'; end if;
    -- The explicit primary association and independent article photos survive.
    update public.review_invitations
      set product_name='Explicit association',product_image_url='https://example.invalid/explicit.png',
          shared_products='[{"product_name":"Photo article","photo_path":"keep.png","publish_photo":true}]'
      where id=fixture.id;
    update public.review_invitations set order_id=order_id where id=fixture.id returning * into fixture;
    if fixture.product_name <> 'Explicit association'
       or fixture.product_image_url <> 'https://example.invalid/explicit.png'
       or fixture.shared_products -> 0 ->> 'photo_path' <> 'keep.png'
       or fixture.shared_products -> 0 ->> 'publish_photo' <> 'true' then
      raise exception 'Explicit association or photo was overwritten';
    end if;
    delete from public.review_invitations where id=fixture.id;
    update public.review_invitations b set order_id=source_id
      where b.id=(select id from invitation_rows_before where preserved ->> 'order_id'=source_id::text);
    checked := checked + 1;
  end loop;
  if checked = 0 then raise exception 'No order fixtures checked'; end if;
  if exists (
    (select * from public.customer_reviews except select * from review_rows_before)
    union all
    (select * from review_rows_before except select * from public.customer_reviews)
  ) then raise exception 'Reviews were changed'; end if;
end;
$test$;

select count(*) as unchanged_reviews from review_rows_before;


do $test$
declare
  source_id uuid;
  invitation_id uuid;
  fixture public.review_invitations;
begin
  select i.project_request_id,i.id into source_id,invitation_id
  from public.review_invitations i
  where i.project_request_id is not null and i.order_id is null
    and exists (select 1 from public.quotes q join public.quote_items qi on qi.quote_id=q.id
                where q.project_request_id=i.project_request_id and q.status::text in ('approved','partially_paid','paid'))
  limit 1;
  if source_id is not null then
    update public.review_invitations set project_request_id=null where id=invitation_id;
    insert into public.review_invitations(customer_name,token_hash,project_request_id)
    values ('Rollback project test',md5(gen_random_uuid()::text),source_id)
    returning * into fixture;
    if fixture.product_name is null then raise exception 'Missing quoted project article'; end if;
    delete from public.review_invitations where id=fixture.id;
    update public.review_invitations set project_request_id=source_id where id=invitation_id;
  end if;
  insert into public.review_invitations(customer_name,token_hash)
  values ('Rollback standalone test',md5(gen_random_uuid()::text)) returning * into fixture;
  if fixture.product_name is not null then raise exception 'Invented article without an order'; end if;
  delete from public.review_invitations where id=fixture.id;
  if exists (
    select 1 from public.review_invitations i join invitation_rows_before b using (id)
    where to_jsonb(i) - array['product_name','product_image_url','shared_products'] <> b.preserved
  ) then raise exception 'Invitation links or other fields changed'; end if;
  if (select prosecdef from pg_proc where oid='public.autofill_review_invitation_products()'::regprocedure) then
    raise exception 'Trigger must respect caller privileges';
  end if;
  if has_function_privilege('anon','public.autofill_review_invitation_products()','execute')
     or has_function_privilege('authenticated','public.autofill_review_invitation_products()','execute') then
    raise exception 'Unexpected public function access';
  end if;
end;
$test$;

rollback;
