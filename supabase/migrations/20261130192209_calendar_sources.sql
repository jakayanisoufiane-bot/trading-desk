alter table public.calendar add column if not exists source text, add column if not exists source_url text, add column if not exists ticker text, add column if not exists period text, add column if not exists comment text;
insert into public.settings values ('bias_state','{}') on conflict (key) do nothing;
