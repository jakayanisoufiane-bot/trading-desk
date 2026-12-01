// Private journal + profile API, protected by a passphrase (sha256 compared to vault).
import { createClient } from "npm:@supabase/supabase-js@2";
const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "content-type, x-desk-pass, apikey, authorization", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const J = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "content-type": "application/json" } });
let HASH = "";
async function sha(t: string) { const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)); return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join(""); }
const fails: Record<string, number[]> = {};
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  let body: any = {};
  try { body = await req.json(); } catch { return J({ error: "bad json" }, 400); }
  const a = body.action;
  if (a === "getProfile") { const { data } = await sb.from("j_profile").select("value").eq("key", "profile").maybeSingle(); return J({ profile: data?.value || {} }); }
  const ip = req.headers.get("x-forwarded-for") || "x"; const now = Date.now();
  fails[ip] = (fails[ip] || []).filter((t) => now - t < 600000);
  if (fails[ip].length >= 8) return J({ error: "too many attempts, wait 10 minutes" }, 429);
  if (!HASH) { const { data } = await sb.rpc("get_secret", { p_name: "journal_pass_hash" }); HASH = data; }
  const pass = req.headers.get("x-desk-pass") || "";
  if (!pass || await sha(pass.trim()) !== HASH) { fails[ip].push(now); return J({ error: "wrong passphrase" }, 401); }
  try {
    if (a === "check") return J({ ok: true });
    if (a === "list") { const { data, error } = await sb.from("j_trades").select("id,data").order("updated_at"); if (error) throw error; const { data: p } = await sb.from("j_profile").select("key,value"); return J({ trades: (data || []).map((r) => ({ ...r.data, id: r.id })), settings: Object.fromEntries((p || []).map((r) => [r.key, r.value])) }); }
    if (a === "put") { const t = body.trade; if (!t?.id || JSON.stringify(t).length > 50000) return J({ error: "bad trade" }, 400); const { error } = await sb.from("j_trades").upsert({ id: String(t.id), data: t, updated_at: new Date().toISOString() }); if (error) throw error; return J({ ok: true }); }
    if (a === "putMany") { const L = (body.trades || []).slice(0, 2000).filter((t: any) => t?.id); const { error } = await sb.from("j_trades").upsert(L.map((t: any) => ({ id: String(t.id), data: t, updated_at: new Date().toISOString() }))); if (error) throw error; return J({ ok: true, n: L.length }); }
    if (a === "del") { const { error } = await sb.from("j_trades").delete().eq("id", String(body.id)); if (error) throw error; return J({ ok: true }); }
    if (a === "set") { const k = String(body.key); if (!["profile", "prop"].includes(k)) return J({ error: "bad key" }, 400); if (JSON.stringify(body.value).length > 400000) return J({ error: "too large" }, 400); const { error } = await sb.from("j_profile").upsert({ key: k, value: body.value, updated_at: new Date().toISOString() }); if (error) throw error; return J({ ok: true }); }
    if (a === "telegram") { const lv = String(body.level); if (!["all", "important", "off"].includes(lv)) return J({ error: "bad level" }, 400); await sb.from("settings").upsert({ key: "telegram", value: { level: lv } }); return J({ ok: true }); }
    return J({ error: "unknown action" }, 400);
  } catch (e) { return J({ error: String((e as any)?.message || e) }, 500); }
});
