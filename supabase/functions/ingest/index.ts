// Trading Desk collector: runs every minute from pg_cron.
import { createClient } from "npm:@supabase/supabase-js@2";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const secretCache: Record<string, string> = {};
async function sec(n: string) {
  if (secretCache[n]) return secretCache[n];
  const { data } = await sb.rpc("get_secret", { p_name: n });
  secretCache[n] = data as string;
  return secretCache[n];
}
const UA = { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) TradingDesk/1.0" };
async function getJSON(url: string, headers: Record<string, string> = {}) {
  const r = await fetch(url, { headers: { ...UA, ...headers }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`${r.status} ${url.split("?")[0]}`);
  return await r.json();
}
const isN = (x: unknown): x is number => typeof x === "number" && isFinite(x);
const clamp = (x: number) => Math.max(-1, Math.min(1, x));

// ---------------- instruments ----------------
const SYMS: [string, string, string][] = [
  ["GC=F", "XAUUSD", "Gold"], ["DX-Y.NYB", "DXY", "Dollar index"], ["2YY=F", "US02Y", "US 2Y yield"],
  ["^FVX", "US05Y", "US 5Y yield"], ["^TNX", "US10Y", "US 10Y yield"], ["^TYX", "US30Y", "US 30Y yield"], ["^IRX", "US03M", "US 3M bill"],
  ["^VIX", "VIX", "VIX"], ["^MOVE", "MOVE", "MOVE"], ["^GSPC", "SPX", "S&P 500"], ["HYG", "HYG", "High-yield credit"],
  ["EURUSD=X", "EURUSD", "EUR/USD"], ["JPY=X", "USDJPY", "USD/JPY"], ["GBPUSD=X", "GBPUSD", "GBP/USD"], ["AUDUSD=X", "AUDUSD", "AUD/USD"],
  ["CAD=X", "USDCAD", "USD/CAD"], ["CHF=X", "USDCHF", "USD/CHF"], ["CL=F", "OIL", "WTI crude"], ["SI=F", "XAGUSD", "Silver"], ["BTC-USD", "BTCUSD", "Bitcoin"],
];
// Fed funds futures roll automatically: the current month and the next 14 (CBOT month codes).
const MC = "FGHJKMNQUVXZ", MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
type ZC = { id: string; ym: string; label: string; days: number };
function zqContracts(): ZC[] {
  const now = new Date(), y = now.getUTCFullYear(), m = now.getUTCMonth(), out: ZC[] = [];
  for (let i = 0; i <= 14; i++) {
    const yy = y + Math.floor((m + i) / 12), mm = (m + i) % 12;
    out.push({ id: "ZQ" + MC[mm] + String(yy).slice(2), ym: `${yy}-${String(mm + 1).padStart(2, "0")}`, label: `${MON[mm]} ${String(yy).slice(2)}`, days: new Date(Date.UTC(yy, mm + 1, 0)).getUTCDate() });
  }
  return out;
}
// FOMC policy decision days (Fed calendar, revised 12 Nov 2026; the 27 Oct 2027 meeting has no decision).
const FOMC = ["2026-12-09", "2027-01-27", "2027-03-17", "2027-04-28", "2027-06-09", "2027-07-28", "2027-09-15", "2027-11-17", "2028-01-26", "2028-03-15"];
function allSyms(): [string, string, string][] { return [...SYMS, ...zqContracts().map((z) => [z.id + ".CBT", z.id, "Fed funds " + z.label] as [string, string, string])]; }
type Q = { price: number; prev: number; d: number; w: number | null; m: number | null; closes: number[]; ts: number[] };

async function quotes(range = "1mo") {
  const out: Record<string, Q> = {};
  const ALL = allSyms();
  for (let i = 0; i < ALL.length; i += 10) {
    const chunk = ALL.slice(i, i + 10);
    const url = `https://query1.finance.yahoo.com/v8/finance/spark?symbols=${chunk.map((s) => encodeURIComponent(s[0])).join(",")}&range=${range}&interval=1d`;
    let j: Record<string, any> = {};
    try { j = await getJSON(url); } catch (_) {
      try { j = await getJSON(url.replace("query1", "query2")); } catch (e) { console.log("spark fail", String(e)); continue; }
    }
    for (const [y, id] of chunk) {
      const r = j[y];
      if (!r || !Array.isArray(r.close)) continue;
      const closes: number[] = [], ts: number[] = [];
      r.close.forEach((c: number | null, k: number) => { if (isN(c)) { closes.push(c); ts.push(r.timestamp[k]); } });
      const price = isN(r.fulldayPrice) ? r.fulldayPrice : closes[closes.length - 1];
      if (!isN(price)) continue;
      const prev = isN(r.fulldayChange) ? price - r.fulldayChange : closes[closes.length - 2];
      const d = isN(r.fulldayChangePercent) ? r.fulldayChangePercent : (price / prev - 1) * 100;
      const back = (n: number) => closes.length > n ? closes[closes.length - 1 - n] : null;
      const w5 = back(5), m0 = back(21);
      out[id] = { price, prev, d, w: isN(w5) ? (price / w5 - 1) * 100 : null, m: isN(m0) ? (price / m0 - 1) * 100 : null, closes, ts };
    }
  }
  return out;
}

// ---------------- notifications ----------------
async function notify(dedupe: string, kind: string, level: string, title: string, body = "", url = "", telegram = false) {
  await sb.from("notifications").upsert({ dedupe, kind, level, title, body, url, telegram }, { onConflict: "dedupe", ignoreDuplicates: true });
}
const escH = (s: string) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]!));
async function flushTelegram() {
  const { data: set } = await sb.from("settings").select("value").eq("key", "telegram").maybeSingle();
  const level = (set?.value as any)?.level ?? "important";
  if (level === "off") return 0;
  let q = sb.from("notifications").select("*").eq("telegram_sent", false).gte("created_at", new Date(Date.now() - 20 * 60000).toISOString()).order("created_at").limit(8);
  if (level !== "all") q = q.eq("telegram", true);
  const { data } = await q;
  if (!data?.length) return 0;
  const tok = await sec("telegram_token"), chat = await sec("telegram_chat");
  let n = 0;
  for (const x of data) {
    const icon = x.level === "pos" ? "🟢" : x.level === "neg" ? "🔴" : x.level === "warn" ? "🟡" : "🟣";
    const text = `${icon} <b>${escH(x.title)}</b>${x.body ? "\n" + escH(String(x.body).slice(0, 600)) : ""}${x.url && /^https:\/\//.test(x.url) ? `\n<a href="${escH(x.url)}">Open</a>` : ""}`;
    const r = await fetch(`https://api.telegram.org/bot${tok}/sendMessage`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: chat, text, parse_mode: "HTML", disable_web_page_preview: true }),
    });
    if (r.ok) { n++; await sb.from("notifications").update({ telegram_sent: true }).eq("id", x.id); }
    else console.log("tg", r.status, await r.text());
  }
  return n;
}

// ---------------- news ----------------
const IMPORTANT = /\b(fed|fomc|powell|warsh|rate (cut|hike|rise)s?|rate-(cut|hike)|cpi|pce|inflation|deflation|payrolls?|nfp|jobs report|unemployment|jobless|gdp|ism|pmi|retail sales|consumer (spending|confidence|sentiment)|tariffs?|trade (war|deal|talks)|export controls?|sanctions?|war|missiles?|drones?|attack|strikes?|ceasefire|blockade|opec|oil|crude|brent|lng|natural gas|energy|iran|israel|gaza|houthis?|yemen|saudi|ukraine|russia|kremlin|china|beijing|taiwan|north korea|treasur(y|ies)|bonds?|yields?|gold|bullion|silver|dollar|greenback|euro|yen|yuan|ecb|lagarde|boj|bank of japan|bank of england|central bank|recession|emergency|default|downgrade|deficit|debt ceiling|shutdown|budget|wall street|s&p 500|nasdaq)\b/i;
const NOISE = /podcast|commentary|cramer|psycholog|relationship|how to |gen z|workplace|smartwatch|recipe|celebrity|netflix|burglary|our favorite|\bwe('|’)re (booking|making|buying)/i;
const TG_NEWS = /\b(fomc|powell|fed (chair|governor|raises|hikes|cuts|holds)|rate (cut|hike|decision)|cpi|pce|nonfarm|payrolls?|nfp|gdp|ism|tariffs?|sanctions?|war|missile|strike on|attack|ceasefire|opec|recession|emergency|default|downgrade|breaking)\b/i;
const TOPICS: [string, RegExp][] = [["Fed & rates", /\bfed\b|fomc|powell|rate (cut|hike|rise)|yield|treasur|bond/i], ["Inflation", /inflation|cpi|pce|prices/i],
  ["Jobs", /payroll|jobs|employment|jobless|labor/i], ["Growth", /gdp|pmi|ism|retail sales|growth|recession|spending/i],
  ["Geopolitics", /war|sanction|tariff|china|russia|ukraine|iran|israel|missile|election|opec|middle east|attack/i], ["Gold", /gold|bullion|precious/i], ["Dollar", /dollar|greenback|dxy/i]];
// Official sources: Fed monetary-policy releases and speeches, ECB press releases and speeches.
const OFFICIAL: [string, string, string, (t: string, l: string) => boolean][] = [
  ["https://www.federalreserve.gov/feeds/press_monetary.xml", "Federal Reserve", "fedpr", () => true],
  ["https://www.federalreserve.gov/feeds/speeches.xml", "Federal Reserve", "fedsp", () => true],
  ["https://www.ecb.europa.eu/rss/press.html", "ECB", "ecb", () => true],
];
const tagx = (x: string, t: string) => { const m = x.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`, "i")); return m ? m[1].replace(/<!\[CDATA\[|\]\]>/g, "").replace(/<[^>]+>/g, "").replace(/&#39;|&rsquo;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).trim() : ""; };
async function official() {
  const rows: any[] = [];
  for (const [url, src, pre, keep] of OFFICIAL) {
    try {
      const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(12000) });
      if (!r.ok) throw new Error(String(r.status));
      const x = await r.text();
      for (const it of (x.match(/<item[\s>][\s\S]*?<\/item>/gi) || []).slice(0, 15)) {
        const title = tagx(it, "title"), link = tagx(it, "link"), pub = Date.parse(tagx(it, "pubDate") || tagx(it, "dc:date"));
        if (!title || !/^https:\/\//.test(link) || !isFinite(pub) || !keep(title, link)) continue;
        if (Date.now() - pub > 14 * 864e5) continue;
        const text = title + " " + tagx(it, "description");
        const policy = pre === "fedpr" ? /fomc statement|federal reserve issues fomc|implementation note|federal funds rate/i.test(title) : pre === "fedsp" ? /powell|warsh|chair/i.test(title) : /monetary policy decisions?/i.test(title);
        rows.push({ id: pre + ":" + link.replace(/^https:\/\/[^/]+/, "").slice(0, 180), title: title.slice(0, 400), summary: tagx(it, "description").slice(0, 600), url: link, source: src, category: "official",
          published_at: new Date(pub).toISOString(), tags: ["Official", ...TOPICS.filter(([, re]) => re.test(text)).map(([t]) => t)], important: policy });
      }
    } catch (e) { console.log("official", src, String(e)); }
  }
  return rows;
}
async function news() {
  const fk = await sec("finnhub_key");
  const rows: any[] = [];
  for (const cat of ["forex", "general"]) {
    try {
      const a = await getJSON(`https://finnhub.io/api/v1/news?category=${cat}&token=${fk}`);
      for (const n of a.slice(0, 60)) {
        if (!n.headline || !n.datetime) continue;
        const text = n.headline + " " + (n.summary || "");
        if (NOISE.test(n.headline)) continue;
        if (cat === "general" && !IMPORTANT.test(text)) continue; // general feed: keep market-moving only
        rows.push({
          id: "fh" + n.id, title: n.headline.slice(0, 400), summary: String(n.summary || "").replace(/<[^>]+>/g, "").slice(0, 600),
          url: /^https:\/\//.test(n.url || "") ? n.url : null, source: n.source, category: cat,
          published_at: new Date(n.datetime * 1000).toISOString(), tags: TOPICS.filter(([, r]) => r.test(text)).map(([t]) => t),
          important: TG_NEWS.test(n.headline),
        });
      }
    } catch (e) { console.log("news", cat, String(e)); }
  }
  rows.push(...await official());
  if (!rows.length) return 0;
  const ids = rows.map((r) => r.id);
  const { data: have } = await sb.from("news").select("id").in("id", ids);
  const seen = new Set((have || []).map((x: any) => x.id));
  const fresh = rows.filter((r) => !seen.has(r.id));
  if (!fresh.length) return 0;
  await sb.from("news").upsert(fresh, { onConflict: "id", ignoreDuplicates: true });
  const recent = fresh.filter((r) => Date.now() - Date.parse(r.published_at) < 6 * 3600e3);
  const { data: lastTg } = await sb.from("notifications").select("title").eq("kind", "news").eq("telegram", true).gte("created_at", new Date(Date.now() - 2 * 3600e3).toISOString());
  const words = (t: string) => new Set(t.toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((w) => w.length > 3));
  const sent = (lastTg || []).map((x: any) => words(x.title));
  const similar = (t: string) => { const a = words(t); return sent.some((b) => { let c = 0; a.forEach((w) => { if (b.has(w)) c++; }); return c / Math.max(1, Math.min(a.size, b.size)) >= 0.6; }); };
  for (const r of recent) {
    let tg = r.important && Date.now() - Date.parse(r.published_at) < 30 * 60000;
    if (tg && similar(r.title)) tg = false; else if (tg) sent.push(words(r.title));
    await notify("news:" + r.id, "news", "info", r.title, `${r.source}${r.tags.length ? " · " + r.tags.join(", ") : ""}`, r.url || "", tg);
  }
  return fresh.length;
}

// ---------------- calendar ----------------
const INV = /unemploy|jobless|claims|continuing/i;
async function calendar() {
  const from = new Date(Date.now() - 8 * 864e5).toISOString(), to = new Date(Date.now() + 8 * 864e5).toISOString();
  let rows: any[] = [];
  try {
    const j = await getJSON(`https://economic-calendar.tradingview.com/events?from=${from}&to=${to}&countries=US,EU,GB,JP,CN,CA,DE,CH,AU`, { Origin: "https://www.tradingview.com", Referer: "https://www.tradingview.com/" });
    rows = (j.result || []).map((e: any) => ({
      id: "tv" + e.id, country: e.country, title: e.title, impact: e.importance >= 1 ? "High" : e.importance === 0 ? "Medium" : "Low",
      event_at: e.date, actual: e.actual == null ? null : String(e.actual) + (e.unit === "%" ? "%" : e.scale || ""),
      forecast: e.forecast == null ? null : String(e.forecast) + (e.unit === "%" ? "%" : e.scale || ""),
      previous: e.previous == null ? null : String(e.previous) + (e.unit === "%" ? "%" : e.scale || ""),
      updated_at: new Date().toISOString(), _a: e.actual, _f: e.forecast,
      source: e.source || null, source_url: /^https?:\/\//.test(e.source_url || "") ? String(e.source_url).replace(/^http:/, "https:") : null,
      ticker: e.ticker || null, period: e.period || null, comment: e.comment ? String(e.comment).slice(0, 1200) : null,
    }));
  } catch (e) {
    console.log("tv cal", String(e));
    const cc: Record<string, string> = { USD: "US", EUR: "EU", GBP: "GB", JPY: "JP", CNY: "CN", CAD: "CA", CHF: "CH", AUD: "AU" };
    const a = await getJSON("https://nfs.faireconomy.media/ff_calendar_thisweek.json");
    rows = a.filter((e: any) => cc[e.country]).map((e: any) => ({
      id: "ff" + (e.country + e.title + e.date).replace(/\W/g, ""), country: cc[e.country], title: e.title, impact: e.impact,
      event_at: new Date(e.date).toISOString(), actual: null, forecast: e.forecast || null, previous: e.previous || null, updated_at: new Date().toISOString(),
    }));
  }
  if (!rows.length) return 0;
  const { data: before } = await sb.from("calendar").select("id,actual").in("id", rows.map((r) => r.id));
  const had = new Map((before || []).map((x: any) => [x.id, x.actual]));
  await sb.from("calendar").upsert(rows.map(({ _a, _f, ...r }) => r), { onConflict: "id" });
  const now = Date.now();
  for (const r of rows) {
    const t = Date.parse(r.event_at);
    if (r.actual && !had.get(r.id) && now - t < 6 * 3600e3 && r.impact !== "Low") {
      let s = isN(r._a) && isN(r._f) ? r._a - r._f : 0; if (INV.test(r.title)) s = -s;
      const read = r.country === "US" && s ? (s > 0 ? " → dollar positive" : " → dollar negative") : "";
      await notify("data:" + r.id, "data", s > 0 ? "pos" : s < 0 ? "neg" : "info", `${r.country} ${r.title}: ${r.actual}`, `Forecast ${r.forecast ?? "—"} · previous ${r.previous ?? "—"}${read}`, "", r.impact === "High");
    }
    if (r.impact === "High" && ["US", "EU", "GB", "JP", "CN"].includes(r.country) && t > now && t - now <= 15 * 60000)
      await notify("soon:" + r.id, "upcoming", "warn", `In ${Math.max(1, Math.round((t - now) / 60000))} min: ${r.country} ${r.title}`, `Forecast ${r.forecast ?? "—"} · previous ${r.previous ?? "—"}`, "", r.country === "US");
  }
  return rows.length;
}

// ---------------- FRED ----------------
async function fred() {
  const key = await sec("fred_key");
  const ids = ["DFF", "DFII10", "T10YIE", "DGS2", "DGS10", "DGS3MO"];
  let n = 0;
  for (const id of ids) {
    try {
      const j = await getJSON(`https://api.stlouisfed.org/fred/series/observations?series_id=${id}&api_key=${key}&file_type=json&sort_order=desc&limit=200`);
      const rows = (j.observations || []).filter((o: any) => o.value !== ".").map((o: any) => ({ id: "FRED:" + id, d: o.date, v: +o.value }));
      if (rows.length) { await sb.from("series").upsert(rows, { onConflict: "id,d" }); n += rows.length; }
    } catch (e) { console.log("fred", id, String(e)); }
  }
  return n;
}

// ---------------- bias engine (single source of truth) ----------------
// For each upcoming FOMC decision: rate before, rate after implied by futures, odds of a 25 bp move.
// Rate changes the day after the decision. If the decision falls late in the month (≥ 70% of days gone),
// the next month's contract is used when that month has no meeting, like CME FedWatch.
function fedChain(Q: Record<string, Q>, ZC: ZC[], effr: number | undefined, hz: ZC) {
  const impl = (id: string) => Q[id] ? 100 - Q[id].price : null;
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const meetings: any[] = [];
  let before = isN(effr) ? effr : null;
  for (const d of FOMC.filter((x) => x >= today).slice(0, 8)) {
    const ym = d.slice(0, 7), day = +d.slice(8, 10), c = ZC.find((z) => z.ym === ym);
    if (!c || !isN(before)) break;
    const i = ZC.indexOf(c), nxt = ZC[i + 1], nextHasMeeting = nxt && FOMC.some((x) => x.startsWith(nxt.ym));
    let after: number | null = null, method = "", used = c.id;
    if (day / c.days >= 0.7 && nxt && !nextHasMeeting && isN(impl(nxt.id))) { after = impl(nxt.id); method = `${nxt.label} contract (no meeting that month)`; used = nxt.id; }
    else if (isN(impl(c.id))) { const A = impl(c.id) as number; after = (A - before * day / c.days) / ((c.days - day) / c.days); method = `${c.label} contract: ${day} of ${c.days} days at the old rate`; }
    if (!isN(after)) break;
    const odds = (after - before) / 0.25 * 100;
    meetings.push({ date: d, contract: used, label: c.label, day, days: c.days, method, before: +before.toFixed(4), after: +after.toFixed(4), odds: Math.round(odds), cum_bp: isN(effr) ? Math.round((after - effr) * 100) : null, price: Q[used]?.price ?? null });
    before = after;
  }
  const curve = ZC.map((z) => ({ id: z.id, label: z.label, ym: z.ym, price: Q[z.id]?.price ?? null, implied: impl(z.id), w_bp: (() => { const q = Q[z.id]; if (!q) return null; const b = q.closes[q.closes.length - 6]; return isN(b) ? Math.round((b - q.price) * 1000) / 10 : null; })() })).filter((x) => isN(x.implied));
  const next = meetings[0] || null;
  return { effr: effr ?? null, next, meetings, curve, horizon: { id: hz.id, label: hz.label }, fomc: FOMC.filter((x) => x >= today),
    decHikeOdds: next ? next.odds : null, decPrice: next ? next.price : null, path: curve.map((c) => ({ k: c.id, v: c.implied })) };
}
const label = (s: number) => s >= 50 ? "Strongly bullish" : s >= 15 ? "Bullish" : s <= -50 ? "Strongly bearish" : s <= -15 ? "Bearish" : "Neutral";
async function series(id: string, n = 200) {
  const { data } = await sb.from("series").select("d,v").eq("id", id).order("d", { ascending: false }).limit(n);
  return (data || []).reverse() as { d: string; v: number }[];
}
async function computeBias(Q: Record<string, Q>) {
  const ry = await series("FRED:DFII10", 40), tnxD = await series("P:US10Y", 70), effr = await series("FRED:DFF", 5);
  const { data: cal } = await sb.from("calendar").select("*").eq("country", "US").gte("event_at", new Date(Date.now() - 8 * 864e5).toISOString()).lte("event_at", new Date().toISOString());
  const surp = (days: number) => {
    const L = (cal || []).filter((e: any) => e.actual && e.forecast && Date.now() - Date.parse(e.event_at) <= days * 864e5 && e.impact !== "Low").map((e: any) => {
      const a = parseFloat(e.actual), f = parseFloat(e.forecast), p = parseFloat(e.previous || "0");
      if (!isN(a) || !isN(f)) return null;
      let s = clamp((a - f) / Math.max(Math.abs(f) * 0.1, Math.abs(p) * 0.05, 0.05)); if (INV.test(e.title)) s = -s;
      return { s, w: e.impact === "High" ? 2 : 1 };
    }).filter(Boolean) as { s: number; w: number }[];
    if (!L.length) return { s: 0, v: "no US releases" };
    const tw = L.reduce((a, x) => a + x.w, 0);
    return { s: L.reduce((a, x) => a + x.s * x.w, 0) / tw, v: `${L.filter((x) => x.s > .15).length} beat · ${L.filter((x) => x.s < -.15).length} missed` };
  };
  const ch = (id: string, h: string) => { const q = Q[id]; if (!q) return null; return h === "d" ? q.d : h === "w" ? q.w : q.m; };
  const abs = (id: string, h: string) => { const q = Q[id]; if (!q) return null; const n = h === "d" ? 1 : h === "w" ? 5 : 21; const b = q.closes[q.closes.length - 1 - n]; return isN(b) ? q.price - b : null; };
  const bp = (id: string, h: string) => { const a = abs(id, h); return isN(a) ? a * 100 : null; };
  const ZC = zqContracts(), hz = ZC[12];
  const zq = (h: string) => { const a = abs(hz.id, h); return isN(a) ? -a * 100 : null; };
  const ryCh = (h: string) => { if (ry.length < 2) return null; const n = h === "d" ? 1 : h === "w" ? 5 : 21; return (ry[ry.length - 1].v - ry[Math.max(0, ry.length - 1 - n)].v) * 100; };
  // 8-week average of weekly 10y closes (every 5th daily close, excluding the current week)
  let gap: number | null = null;
  if (tnxD.length >= 45 && Q.US10Y) { const w: number[] = []; for (let k = tnxD.length - 6; k >= 0 && w.length < 8; k -= 5) w.push(tnxD[k].v); if (w.length === 8) gap = (Q.US10Y.price - w.reduce((a, x) => a + x, 0) / 8) * 100; }
  const TH: Record<string, any> = { d: { dxy: .35, vix: 6, gold: 1 }, w: { dxy: 1, vix: 12, gold: 2.5 }, m: { dxy: 2, vix: 20, gold: 5 } };
  const sg = (x: number | null, d = 1) => isN(x) ? (x > 0 ? "+" : "") + x.toFixed(d) : "—";
  const out: any = {};
  for (const h of ["d", "w", "m"]) {
    const th = TH[h], path = zq(h), y2 = bp("US02Y", h), y10 = bp("US10Y", h), dxy = ch("DXY", h), vix = ch("VIX", h), gold = ch("XAUUSD", h), sp = surp(h === "d" ? 1.5 : 7), r = ryCh(h);
    const F = (name: string, w: number, s: number | null, val: string, ref: string) => ({ name, w, s: isN(s) ? +clamp(s).toFixed(3) : 0, val, ref });
    const usd = [F(`Fed path to ${hz.label}`, 2, isN(path) ? path / 10 : null, sg(path) + " bp priced", "fed"), F("2-year Treasury yield", 1.5, isN(y2) ? y2 / 15 : null, sg(y2) + " bp", "US02Y"),
      F("10-year Treasury yield", 1, isN(y10) ? y10 / 15 : null, sg(y10) + " bp", "US10Y"), F("US data surprises", 1.5, sp.s, sp.v, "surprises"),
      F("DXY momentum", 1, isN(dxy) ? dxy / th.dxy : null, sg(dxy, 2) + " %", "DXY"), F("Risk-off demand (VIX)", .5, isN(vix) ? vix / th.vix : null, sg(vix) + " %", "VIX")];
    const gld = [F("10y yield vs 8-week average", h === "d" ? 1 : 2, isN(gap) ? -gap / 10 : null, sg(gap) + " bp vs avg", "ma8"), F("Real 10y yield (TIPS)", 1.5, isN(r) ? -r / 10 : null, sg(r) + " bp", "FRED:DFII10"),
      F("Dollar (DXY)", 1.5, isN(dxy) ? -dxy / th.dxy : null, sg(dxy, 2) + " %", "DXY"), F(`Fed path to ${hz.label}`, 1.5, isN(path) ? -path / 10 : null, sg(path) + " bp", "fed"),
      F("US data surprises", 1, -sp.s, sp.v, "surprises"), F("Fear (VIX)", .75, isN(vix) ? vix / th.vix : null, sg(vix) + " %", "VIX"), F("Gold momentum", .5, isN(gold) ? gold / th.gold : null, sg(gold, 2) + " %", "XAUUSD")];
    const score = (L: any[]) => { const tw = L.reduce((a, x) => a + x.w, 0), s = L.reduce((a, x) => a + x.w * x.s, 0) / tw * 100; const nz = L.filter((x) => Math.abs(x.s) > .05), nw = nz.reduce((a, x) => a + x.w, 0); return { score: Math.round(s), conv: nw ? Math.round(nz.filter((x) => Math.sign(x.s) === Math.sign(s)).reduce((a, x) => a + x.w, 0) / nw * 100) : 0 }; };
    out[h] = { usd: { ...score(usd), F: usd }, gold: { ...score(gld), F: gld } };
  }
  const e = effr[effr.length - 1]?.v;
  out.ma8 = gap; out.fed = fedChain(Q, ZC, e, hz);
  // bias alerts: a new label must hold for 30 minutes before it counts; scores need to clear the
  // threshold by 5 points (hysteresis). Telegram only when the direction changes (bullish / neutral / bearish).
  const { data: st } = await sb.from("settings").select("value").eq("key", "bias_state").maybeSingle();
  const state: any = st?.value || {};
  const dir = (l: string) => l.includes("ullish") ? 1 : l.includes("earish") ? -1 : 0;
  const labelH = (s: number, cur: string | undefined) => {
    if (!cur) return label(s);
    const c = label(s); if (c === cur) return c;
    // stay in the current label unless the score is 5 points past the boundary
    for (const d of [5, -5]) if (label(s + d) === cur) return cur;
    return c;
  };
  for (const [k, n] of [["usd", "Dollar"], ["gold", "Gold"]]) {
    const now = out.w[k].score, s0 = state[k] || {};
    const L = labelH(now, s0.label);
    if (!s0.label) { state[k] = { label: L, score: now }; continue; }
    if (L === s0.label) { state[k] = { label: s0.label, score: s0.score }; continue; }
    if (s0.pending !== L) { state[k] = { ...s0, pending: L, since: Date.now() }; continue; }
    if (Date.now() - s0.since < 30 * 60000) continue;
    const dirChange = dir(L) !== dir(s0.label);
    await notify(`bias:${k}:${Date.now()}`, "bias", now > s0.score ? "pos" : "neg", `${n} weekly bias: ${s0.label} → ${L}`, `Score ${sg(s0.score, 0)} → ${sg(now, 0)}, conviction ${out.w[k].conv}%, held 30 min`, "", dirChange);
    state[k] = { label: L, score: now };
  }
  await sb.from("settings").upsert({ key: "bias_state", value: state });
  await sb.from("bias").upsert({ id: "current", data: out, updated_at: new Date().toISOString() });
  return out;
}

// ---------------- moves ----------------
async function moves(Q: Record<string, Q>) {
  const day = new Date().toISOString().slice(0, 10), g = Q.XAUUSD, d = Q.DXY, v = Q.VIX;
  if (g) for (const th of [1, 2, 3]) if (Math.abs(g.d) >= th) await notify(`move:xau:${day}:${th * Math.sign(g.d)}`, "move", g.d > 0 ? "pos" : "neg", `Gold ${g.d > 0 ? "up" : "down"} ${Math.abs(g.d).toFixed(2)}% today`, `Price ${g.price.toFixed(2)}`, "", true);
  if (d && Math.abs(d.d) >= 0.5) await notify(`move:dxy:${day}:${Math.sign(d.d)}`, "move", d.d > 0 ? "pos" : "neg", `Dollar index ${d.d > 0 ? "up" : "down"} ${Math.abs(d.d).toFixed(2)}% today`, `DXY ${d.price.toFixed(3)}`, "", true);
  if (v && v.price >= 25) await notify(`move:vix:${day}`, "move", "neg", `VIX at ${v.price.toFixed(1)}: market stress is high`, "", "", true);
}

// ---------------- main ----------------
Deno.serve(async (req) => {
  const key = req.headers.get("x-desk-key") || new URL(req.url).searchParams.get("k");
  if (!key || key !== await sec("cron_key")) return new Response("forbidden", { status: 403 });
  const t0 = Date.now(), min = new Date().getUTCMinutes(), detail: Record<string, unknown> = {};
  const step = async (name: string, fn: () => Promise<unknown>) => { try { detail[name] = await fn(); } catch (e) { detail[name] = "ERR " + String(e); } };
  const force = new URL(req.url).searchParams.get("full") === "1";
  let Q: Record<string, Q> = {};
  await step("quotes", async () => {
    Q = await quotes("6mo");
    const rows = allSyms().filter(([, id]) => Q[id]).map(([, id, lab]) => ({ symbol: id, label: lab, price: Q[id].price, prev_close: Q[id].prev, change_pct: Q[id].d, week_pct: Q[id].w, month_pct: Q[id].m, source: "yahoo", updated_at: new Date().toISOString() }));
    if (rows.length) await sb.from("quotes").upsert(rows, { onConflict: "symbol" });
    // drop expired fed funds contracts so the site never shows a stale month
    const live = zqContracts().map((z) => z.id);
    await sb.from("quotes").delete().like("symbol", "ZQ%").not("symbol", "in", `(${live.join(",")})`);
    // daily closes history for charts and the 8-week average
    const hist: any[] = [];
    const fullHist = force || min % 15 === 0;
    for (const id of Object.keys(Q)) {
      const q = Q[id]; if (!q) continue;
      q.closes.forEach((c, k) => (fullHist || k >= q.closes.length - 2) && hist.push({ id: "P:" + id, d: new Date(q.ts[k] * 1000).toLocaleDateString("en-CA", { timeZone: "America/New_York" }), v: k === q.closes.length - 1 ? q.price : c }));
      // de-duplicate dates inside one batch (last value wins)
    }
    const uniq = new Map(hist.map((h) => [h.id + "|" + h.d, h]));
    if (uniq.size) await sb.from("series").upsert([...uniq.values()], { onConflict: "id,d" });
    return rows.length;
  });
  await step("news", news);
  if (force || min % 5 === 0) await step("calendar", calendar); else await step("calendar_soon", async () => {
    // still fire the 15-minute warnings every minute from stored rows
    const { data } = await sb.from("calendar").select("*").eq("impact", "High").gte("event_at", new Date().toISOString()).lte("event_at", new Date(Date.now() + 15 * 60000).toISOString());
    for (const r of data || []) if (["US", "EU", "GB", "JP", "CN"].includes(r.country)) await notify("soon:" + r.id, "upcoming", "warn", `In ${Math.max(1, Math.round((Date.parse(r.event_at) - Date.now()) / 60000))} min: ${r.country} ${r.title}`, `Forecast ${r.forecast ?? "—"} · previous ${r.previous ?? "—"}`, "", r.country === "US");
    return (data || []).length;
  });
  if (force || min === 7 || min === 37) await step("fred", fred);
  if (Object.keys(Q).length) { await step("bias", async () => { const b = await computeBias(Q); return { usd: b.w.usd.score, gold: b.w.gold.score }; }); await step("moves", () => moves(Q)); }
  // daily bias log at 07:00 UTC+1 (06:xx UTC) on weekdays
  const now = new Date();
  if (force || (now.getUTCHours() === 6 && min === 5 && now.getUTCDay() >= 1 && now.getUTCDay() <= 5)) await step("biaslog", async () => {
    const { data } = await sb.from("bias").select("data").eq("id", "current").maybeSingle();
    if (data && Q.DXY && Q.XAUUSD) await sb.from("bias_log").upsert({ d: now.toISOString().slice(0, 10), data: { usd: { d: data.data.d.usd.score, w: data.data.w.usd.score, m: data.data.m.usd.score }, gold: { d: data.data.d.gold.score, w: data.data.w.gold.score, m: data.data.m.gold.score } }, dxy: Q.DXY.price, xau: Q.XAUUSD.price }, { onConflict: "d", ignoreDuplicates: true });
    return true;
  });
  await step("telegram", flushTelegram);
  const ok = !Object.values(detail).some((v) => typeof v === "string" && v.startsWith("ERR"));
  await sb.from("ingest_runs").insert({ ok, detail: { ...detail, ms: Date.now() - t0 } });
  if (min === 0) await sb.from("ingest_runs").delete().lt("at", new Date(Date.now() - 2 * 864e5).toISOString());
  return new Response(JSON.stringify({ ok, detail, ms: Date.now() - t0 }), { headers: { "content-type": "application/json" } });
});
