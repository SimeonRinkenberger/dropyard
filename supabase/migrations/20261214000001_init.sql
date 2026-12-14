-- Dropyard: check-in, photos and billing for a wood drop-off yard.
-- Everything lives in its own schema that the public API does not expose.
-- Only the edge function (which connects as the database owner) can read or write it.

create schema if not exists dropyard;
revoke all on schema dropyard from public, anon, authenticated;

create table if not exists dropyard.settings (
  id int primary key check (id = 1),
  data jsonb not null default '{}'::jsonb,   -- yard name, hours, prices, rules (merged over the function's defaults)
  admin_hash text,                           -- owner passcode (PBKDF2); null until the owner claims the yard
  updated_at timestamptz not null default now()
);
insert into dropyard.settings (id) values (1) on conflict (id) do nothing;

create table if not exists dropyard.customers (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  name text not null,
  company text,
  phone text not null unique,                -- 10 digits, the sign-in name
  email text,
  plate text,
  pin_hash text not null,
  status text not null default 'active' check (status in ('active', 'banned')),
  ban_reason text,
  billing text not null default 'pay_per_load' check (billing in ('pay_per_load', 'account')),
  account_requested boolean not null default false,
  agreed_rules_at timestamptz,
  notes text
);

create table if not exists dropyard.sessions (
  token_hash text primary key,
  kind text not null check (kind in ('customer', 'admin')),
  customer_id uuid references dropyard.customers (id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index if not exists sessions_customer on dropyard.sessions (customer_id);

create sequence if not exists dropyard.ticket_seq start 1001;

create table if not exists dropyard.drops (
  id uuid primary key default gen_random_uuid(),
  ticket_no int not null unique default nextval('dropyard.ticket_seq'),
  created_at timestamptz not null default now(),
  customer_id uuid not null references dropyard.customers (id),
  load_type text not null,
  load_name text not null,
  price_cents int not null,
  materials text[] not null default '{}',
  plate text,
  note text,
  pay_method text not null check (pay_method in ('account', 'office', 'online')),
  status text not null default 'unpaid' check (status in ('unpaid', 'paid', 'void')),
  paid_at timestamptz,
  paid_via text,
  flagged boolean not null default false,
  flag_reason text,
  admin_note text,
  seen boolean not null default false
);
create index if not exists drops_created on dropyard.drops (created_at desc);
create index if not exists drops_customer on dropyard.drops (customer_id, created_at desc);

create table if not exists dropyard.drop_photos (
  id uuid primary key default gen_random_uuid(),
  drop_id uuid not null references dropyard.drops (id) on delete cascade,
  path text not null,
  created_at timestamptz not null default now()
);
create index if not exists drop_photos_drop on dropyard.drop_photos (drop_id);

create table if not exists dropyard.payments (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  customer_id uuid not null references dropyard.customers (id),
  amount_cents int not null,
  method text not null,
  note text,
  drop_ids uuid[] not null default '{}'
);
create index if not exists payments_customer on dropyard.payments (customer_id, created_at desc);

create table if not exists dropyard.login_attempts (
  key text not null,
  at timestamptz not null default now()
);
create index if not exists login_attempts_key on dropyard.login_attempts (key, at desc);

alter table dropyard.settings enable row level security;
alter table dropyard.customers enable row level security;
alter table dropyard.sessions enable row level security;
alter table dropyard.drops enable row level security;
alter table dropyard.drop_photos enable row level security;
alter table dropyard.payments enable row level security;
alter table dropyard.login_attempts enable row level security;

-- Private bucket for load photos. The function uploads them and hands out short-lived links.
insert into storage.buckets (id, name, public, file_size_limit)
values ('dropyard-photos', 'dropyard-photos', false, 3145728)
on conflict (id) do nothing;
