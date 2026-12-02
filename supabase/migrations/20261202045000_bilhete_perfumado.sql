with variants(product_code, code, label, cents, minimum_quantity) as (values
('bilhete_perfumado','bilhete_perfumado:cavalinho_gesso','Cavalinho · Gesso perfumado',200,12),
('bilhete_perfumado','bilhete_perfumado:margarida_classica_sabonete','Margarida Clássica · Sabonete',200,12),
('bilhete_perfumado','bilhete_perfumado:margarida_classica_cera','Margarida Clássica · Cera',200,12),
('bilhete_perfumado','bilhete_perfumado:margarida_coracao_sabonete','Margarida com Coração · Sabonete',200,12),
('bilhete_perfumado','bilhete_perfumado:margarida_coracao_cera','Margarida com Coração · Cera',200,12),
('bilhete_perfumado','bilhete_perfumado:coracao_noivos_sabonete','Coração dos Noivos · Sabonete',280,12),
('bilhete_perfumado','bilhete_perfumado:orquidea_sabonete','Orquídea · Sabonete',300,12)
)
insert into public.product_variants(product_id, code, label, unit_amount, minimum_quantity)
select p.id, v.code, v.label, v.cents, v.minimum_quantity
from variants v join public.products p on p.code=v.product_code
on conflict (code) do update set label=excluded.label, unit_amount=excluded.unit_amount, minimum_quantity=excluded.minimum_quantity, active=true;
