-- Run once in the Supabase SQL editor after the migrations and after deploying the functions.
-- Replace every <...> value. Never commit real values.

-- API keys (free tiers are enough)
select vault.create_secret('<FRED_API_KEY>', 'fred_key');          -- https://fred.stlouisfed.org/docs/api/api_key.html
select vault.create_secret('<FINNHUB_API_KEY>', 'finnhub_key');    -- https://finnhub.io
-- Optional Telegram alerts
select vault.create_secret('<TELEGRAM_BOT_TOKEN>', 'telegram_token');
select vault.create_secret('<TELEGRAM_CHAT_ID>', 'telegram_chat');
-- Journal passphrase (stored as a SHA-256 hash)
select vault.create_secret(encode(digest('<YOUR PASSPHRASE>','sha256'),'hex'), 'journal_pass_hash');

-- Run the collector every minute
select cron.schedule('desk-ingest', '* * * * *', $$
  select net.http_post(
    url := 'https://<PROJECT_REF>.supabase.co/functions/v1/ingest',
    headers := jsonb_build_object('content-type','application/json',
      'x-desk-key', (select decrypted_secret from vault.decrypted_secrets where name = 'cron_key')),
    body := '{}'::jsonb)
$$);
