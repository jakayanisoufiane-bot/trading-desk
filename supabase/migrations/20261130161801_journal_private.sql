create table public.j_trades (id text primary key, data jsonb not null, updated_at timestamptz default now());
create table public.j_profile (key text primary key, value jsonb not null, updated_at timestamptz default now());
alter table public.j_trades enable row level security;
alter table public.j_profile enable row level security;
-- no policies: only the server function (service role) can read or write
insert into public.j_profile values ('profile','{"name":"Trader","handle":"trader"}');
create extension if not exists pgcrypto;
-- Set your journal passphrase separately (see README), never in a migration:
--   select vault.create_secret(encode(digest('YOUR PASSPHRASE','sha256'),'hex'),'journal_pass_hash');
