alter table public.review_invitations add column if not exists shared_products jsonb not null default '[]'::jsonb check (jsonb_typeof(shared_products) = 'array');
