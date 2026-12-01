create extension if not exists pg_cron;
create extension if not exists pg_net;
create extension if not exists supabase_vault;

create or replace function public.get_secret(p_name text) returns text
language sql security definer set search_path = '' as $$
  select decrypted_secret from vault.decrypted_secrets where name = p_name limit 1
$$;
revoke all on function public.get_secret(text) from public, anon, authenticated;
grant execute on function public.get_secret(text) to service_role;

-- latest value per instrument / series
create table public.quotes (
  symbol text primary key,
  label text,
  price double precision,
  prev_close double precision,
  change_pct double precision,
  week_pct double precision,
  month_pct double precision,
  source text,
  updated_at timestamptz not null default now()
);
-- daily history (yields, fred, prices)
create table public.series (
  id text not null,
  d date not null,
  v double precision not null,
  primary key (id, d)
);
create table public.news (
  id text primary key,
  title text not null,
  summary text,
  url text,
  source text,
  category text,
  published_at timestamptz not null,
  tags text[] default '{}',
  important boolean default false,
  created_at timestamptz not null default now()
);
create index news_pub on public.news (published_at desc);
create table public.calendar (
  id text primary key,
  country text, title text, impact text,
  event_at timestamptz,
  actual text, forecast text, previous text,
  updated_at timestamptz not null default now()
);
create index cal_at on public.calendar (event_at);
create table public.notifications (
  id bigint generated always as identity primary key,
  dedupe text unique,
  kind text not null,          -- news | data | upcoming | move | bias | brief | system
  level text default 'info',   -- info | pos | neg | warn
  title text not null,
  body text,
  url text,
  created_at timestamptz not null default now(),
  telegram_sent boolean default false
);
create index notif_at on public.notifications (created_at desc);
create table public.ingest_runs (
  id bigint generated always as identity primary key,
  at timestamptz default now(),
  ok boolean, detail jsonb
);

-- public read for market data, no client writes
alter table public.quotes enable row level security;
alter table public.series enable row level security;
alter table public.news enable row level security;
alter table public.calendar enable row level security;
alter table public.notifications enable row level security;
alter table public.ingest_runs enable row level security;
create policy "read quotes" on public.quotes for select to anon, authenticated using (true);
create policy "read series" on public.series for select to anon, authenticated using (true);
create policy "read news" on public.news for select to anon, authenticated using (true);
create policy "read calendar" on public.calendar for select to anon, authenticated using (true);
create policy "read notifications" on public.notifications for select to anon, authenticated using (true);

alter publication supabase_realtime add table public.quotes, public.news, public.notifications, public.calendar;
