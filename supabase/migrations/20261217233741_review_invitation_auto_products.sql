
create or replace function public.autofill_review_invitation_products()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  item record;
  catalog_name text;
  catalog_image text;
  resolved_name text;
  resolved_image text;
  resolved jsonb := '[]'::jsonb;
begin
  -- Explicit associations and independent testimonials always win.
  if nullif(btrim(new.product_name), '') is not null
     or new.source_origin is distinct from 'invite'
     or (new.order_id is null and new.project_request_id is null) then
    return new;
  end if;

  for item in
    with chosen_order as (
      select o.id from public.orders o
      where o.id = new.order_id
         or (new.order_id is null and o.project_request_id = new.project_request_id
             and o.order_status::text = 'completed')
      order by (o.id = new.order_id) desc nulls last, o.created_at desc, o.id
      limit 1
    ), order_lines as (
      select oi.id, oi.created_at, oi.name as item_name, oi.product_id,
             oi.product_code, oi.product_snapshot ->> 'productName' as snapshot_name,
             oi.product_snapshot ->> 'imagePath' as snapshot_image
      from public.order_items oi join chosen_order o on o.id = oi.order_id
    ), chosen_quote as (
      select q.id from public.quotes q
      where q.project_request_id = new.project_request_id
        and q.status::text in ('approved','partially_paid','paid')
        and not exists (select 1 from order_lines)
      order by q.version desc, q.created_at desc, q.id
      limit 1
    ), lines as (
      select * from order_lines
      union all
      select qi.id, qi.created_at, qi.description, null::uuid, null::text,
             null::text, null::text
      from public.quote_items qi join chosen_quote q on q.id = qi.quote_id
    )
    select * from lines
    where nullif(btrim(item_name), '') is not null
      and lower(btrim(item_name)) !~ '^(portes([[:space:]]|$)|envio$|transporte$|shipping([[:space:]]|$)|delivery([[:space:]]|$))'
    order by created_at, id
  loop
    catalog_name := null;
    catalog_image := null;
    select p.name, p.image_path into catalog_name, catalog_image
    from public.products p
    where p.id = item.product_id
       or p.code = item.product_code
       or lower(btrim(p.name)) = lower(btrim(regexp_replace(
         coalesce(nullif(btrim(item.snapshot_name), ''), item.item_name),
         '[[:space:]]*(\([^)]*\)|\|[^|]*)[[:space:]]*$', ''
       )))
    order by (p.id = item.product_id) desc nulls last,
             (p.code = item.product_code) desc nulls last, p.id
    limit 1;

    resolved_name := coalesce(catalog_name, nullif(btrim(item.snapshot_name), ''), btrim(item.item_name));
    resolved_image := coalesce(nullif(catalog_image, ''), nullif(item.snapshot_image, ''));
    if resolved_image is not null then
      if resolved_image !~ '^https?://' and resolved_image !~ '^assets/' then
        resolved_image := null;
      elsif resolved_image ~ '^assets/' then
        resolved_image := 'https://love-essences.pt/' || resolved_image;
      end if;
    end if;
    if not resolved @> jsonb_build_array(jsonb_build_object('product_name', resolved_name)) then
      resolved := resolved || jsonb_build_array(jsonb_build_object(
        'product_name', resolved_name, 'product_image_url', resolved_image
      ));
    end if;
  end loop;

  if jsonb_array_length(resolved) > 0 then
    new.product_name := resolved -> 0 ->> 'product_name';
    new.product_image_url := coalesce(new.product_image_url, resolved -> 0 ->> 'product_image_url');
    -- Keep any previously saved per-article photos and publication choices.
    new.shared_products := coalesce(new.shared_products, '[]'::jsonb);
    for item in select value as product from jsonb_array_elements(resolved) with ordinality as x(value, position) where position > 1 loop
      if not new.shared_products @> jsonb_build_array(jsonb_build_object('product_name', item.product ->> 'product_name')) then
        new.shared_products := new.shared_products || jsonb_build_array(item.product);
      end if;
    end loop;
  end if;
  return new;
end;
$function$;
revoke all on function public.autofill_review_invitation_products() from public, anon, authenticated;
grant execute on function public.autofill_review_invitation_products() to service_role;
create trigger review_invitation_autofill_products
before insert or update of order_id, project_request_id on public.review_invitations
for each row execute function public.autofill_review_invitation_products();

-- Fill only missing associations; existing links, photos, reviews and consent stay intact.
update public.review_invitations
set order_id = order_id
where nullif(btrim(product_name), '') is null
  and source_origin = 'invite'
  and (order_id is not null or project_request_id is not null);
