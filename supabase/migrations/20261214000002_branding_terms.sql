-- Logo, a terms document customers agree to, and after-hours drops for account customers.

alter table dropyard.customers
  add column if not exists agreed_terms_version text,
  add column if not exists agreed_terms_at timestamptz;

alter table dropyard.drops
  add column if not exists after_hours boolean not null default false;

-- Public bucket for the yard's logo and its terms document. Both are shown to anyone who opens the app,
-- so they need links that do not expire. Only the function can write to it.
insert into storage.buckets (id, name, public, file_size_limit)
values ('dropyard-public', 'dropyard-public', true, 10485760)
on conflict (id) do nothing;
