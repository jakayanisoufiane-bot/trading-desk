create table public.bias (id text primary key, data jsonb not null, updated_at timestamptz default now());
create table public.bias_log (d date primary key, data jsonb not null, dxy double precision, xau double precision, created_at timestamptz default now());
create table public.briefs (
  id text primary key, kind text not null check (kind in ('daily','weekly')), date date not null,
  summary text, usd jsonb, gold jsonb, sections jsonb, geopolitics jsonb, fedspeak jsonb, sources jsonb,
  created_at timestamptz not null default now());
create table public.settings (key text primary key, value jsonb not null);
insert into public.settings values ('telegram', '{"level":"important"}');
alter table public.bias enable row level security;
alter table public.bias_log enable row level security;
alter table public.briefs enable row level security;
alter table public.settings enable row level security;
create policy "read bias" on public.bias for select to anon, authenticated using (true);
create policy "read bias_log" on public.bias_log for select to anon, authenticated using (true);
create policy "read briefs" on public.briefs for select to anon, authenticated using (true);
alter table public.notifications add column telegram boolean default false;
alter publication supabase_realtime add table public.bias, public.briefs;

-- every new brief becomes a notification (telegram too)
create or replace function public.brief_notify() returns trigger language plpgsql security definer set search_path='' as $$
begin
  insert into public.notifications(dedupe,kind,level,title,body,telegram)
  values ('brief:'||new.id,'brief','info',
    initcap(new.kind)||' brief: USD '||coalesce(new.usd->>'bias','—')||', gold '||coalesce(new.gold->>'bias','—'),
    left(coalesce(new.summary,''),400), true)
  on conflict (dedupe) do nothing;
  return new;
end $$;
create trigger briefs_notify after insert on public.briefs for each row execute function public.brief_notify();

-- random key the cron job uses to call the ingest function
select vault.create_secret(encode(gen_random_bytes(24),'hex'),'cron_key');
