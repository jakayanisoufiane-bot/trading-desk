# Trading Desk

A self-hosted macro dashboard for gold (XAU/USD) and US dollar (DXY) traders.

It turns rates, Fed pricing, economic data and risk sentiment into a transparent dollar and gold **bias score** from −100 (bearish) to +100 (bullish). It shows every factor behind each score, keeps a record of its own calls, and sends alerts to Telegram.

> **Context, not signals.** A 568-week backtest (2016–2026) found that no macro score called gold's direction on its own. The scores help size the expected move and cut drawdown. The single best gold factor was the US 10-year yield trading below its 8-week average. Use the desk as context for your own setups, never as an entry signal. Nothing here is financial advice.

## Features

- **Bias engine**: dollar and gold scores for the day, week and month, each built from weighted factors that score −1 to +1. Conviction is the share of weight that agrees with the final sign.
- **Fed pricing**: odds for each upcoming FOMC decision and the implied rate path, computed from 30-day fed funds futures (same method as CME FedWatch).
- **Market stress**: VIX, MOVE, high-yield credit and the real 10-year yield.
- **Economic calendar** with forecasts, actuals and automatic surprise scoring.
- **News feed**: market-moving headlines plus official Fed and ECB releases.
- **Track record**: each daily bias is logged and checked against what price actually did.
- **Trading journal**: private, protected by a passphrase, stored server-side.
- **Alerts** on the dashboard and on Telegram: big moves, data releases, events 15 minutes away, bias changes.
- **Optional AI briefs**: daily and weekly written briefs can be inserted into the `briefs` table by any scheduled job (for example an LLM agent reading the desk's own tables).

## How it works

```
pg_cron (every minute)
   └─> Edge Function "ingest"
         ├─ quotes: Yahoo Finance (gold, DXY, yields, VIX, MOVE, fed funds futures…)
         ├─ FRED: effective fed funds, real 10y yield, breakevens
         ├─ calendar: TradingView economic calendar (fallback: Forex Factory feed)
         ├─ news: Finnhub + Federal Reserve and ECB RSS
         ├─ bias engine → table "bias"
         └─ notifications → Telegram
web/index.html  ──reads (Supabase realtime, read-only)──>  Postgres tables
Edge Function "journal"  ──private trades and profile──>  j_trades / j_profile
```

Everything runs on a free Supabase project plus any static host (Vercel, Netlify, GitHub Pages).

## Setup

1. Create a Supabase project.
2. Apply the migrations in `supabase/migrations/` (Supabase CLI: `supabase db push`, or paste them in order into the SQL editor).
3. Deploy the functions:
   ```
   supabase functions deploy ingest --no-verify-jwt
   supabase functions deploy journal --no-verify-jwt
   ```
4. Open `supabase/setup.example.sql`, fill in your values (free FRED and Finnhub keys, optional Telegram bot, journal passphrase, project ref) and run it in the SQL editor. This stores your keys in Supabase Vault and starts the one-minute collector.
5. In `web/index.html`, replace `YOUR_PROJECT_REF` and `YOUR_SUPABASE_PUBLISHABLE_KEY` with your project's values (Project Settings → API). The publishable key is meant to be public; the database only allows reads of market data.
6. Deploy the `web` folder to any static host.

## Security

- No secrets live in this repository. API keys, the Telegram token and the journal passphrase hash are read at runtime from Supabase Vault through `get_secret`, which only the service role can call.
- Market-data tables are read-only for the public key. Journal tables have no public policies at all; only the `journal` function can touch them, after checking the passphrase (with rate limiting).
- The collector only runs when called with the vault-stored `cron_key`.

## Data sources and terms

Yahoo Finance and the TradingView calendar endpoint are unofficial and can change or rate-limit without notice. Check each provider's terms before using this for anything beyond personal use. FRED, Finnhub, the Federal Reserve and the ECB provide official APIs and feeds.

## Contributing

Issues and pull requests are welcome, especially new bias factors (with backtest evidence), more data sources, broker CSV import for the journal, and documentation.

## License

MIT
