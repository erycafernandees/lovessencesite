-- As encomendas já têm shipping_address; os pedidos personalizados passam
-- a usar o mesmo formato. As permissões e políticas da tabela mantêm-se.
alter table public.project_requests
  add column if not exists shipping_address jsonb;
