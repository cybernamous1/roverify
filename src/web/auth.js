import { first, batch, exec } from "../lib/db.js";
import { memo, forget, rateLimit } from "../lib/cache.js";

const SESSION_COOKIE = "__Host-rv_session";
const STATE_COOKIE = "__Host-rv_state";
const SESSION_TTL = 7 * 24 * 3600;
const MAX_GUILDS = 200;
const API = "https://discord.com/api/v10";
const now = () => Math.floor(Date.now() / 1000);
const b64url = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const randomToken = n => b64url(crypto.getRandomValues(new Uint8Array(n)));
const sha256 = async text => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map(b => b.toString(16).padStart(2, "0")).join("");

export const baseUrl = (env, request) => (env.PUBLIC_URL || new URL(request.url).origin).replace(/\/+$/, "");
const cookies = request => Object.fromEntries((request.headers.get("cookie") || "").split(/;\s*/).filter(Boolean).map(c => { const i = c.indexOf("="); return [c.slice(0, i), c.slice(i + 1)]; }));
const cookie = (name, value, maxAge) => `${name}=${value}; Max-Age=${maxAge}; Path=/; HttpOnly; Secure; SameSite=Lax`;
const HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" };
const redirect = (location, ...setCookies) => {
  const headers = new Headers({ ...HEADERS, location });
  setCookies.forEach(c => headers.append("set-cookie", c));
  return new Response(null, { status: 302, headers });
};

export function login(request, env) {
  if (!env.DISCORD_CLIENT_SECRET || !env.DISCORD_APPLICATION_ID) return new Response("Dashboard login is not configured (DISCORD_CLIENT_SECRET missing).", { status: 500, headers: HEADERS });
  const ip = request.headers.get("cf-connecting-ip") || "?";
  if (rateLimit(`login:${ip}`, 15, 60_000)) return new Response("Too many attempts. Try again in a minute.", { status: 429, headers: HEADERS });
  const state = randomToken(24);
  const url = new URL("https://discord.com/oauth2/authorize");
  url.search = new URLSearchParams({
    client_id: env.DISCORD_APPLICATION_ID, response_type: "code", scope: "identify guilds",
    redirect_uri: `${baseUrl(env, request)}/auth/callback`, state, prompt: "none"
  }).toString();
  return redirect(url.toString(), cookie(STATE_COOKIE, state, 600));
}

export async function callback(request, env, ctx) {
  const url = new URL(request.url);
  const expected = cookies(request)[STATE_COOKIE];
  const clear = cookie(STATE_COOKIE, "", 0);
  const fail = reason => redirect(`/?error=${reason}`, clear);
  if (url.searchParams.get("error")) return fail("denied");
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code || !state || !expected || state !== expected) return fail("state");
  if (rateLimit(`cb:${request.headers.get("cf-connecting-ip") || "?"}`, 15, 60_000)) return fail("rate");

  let token, user, guilds;
  try {
    const res = await fetch(`${API}/oauth2/token`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: env.DISCORD_APPLICATION_ID, client_secret: env.DISCORD_CLIENT_SECRET, grant_type: "authorization_code", code, redirect_uri: `${baseUrl(env, request)}/auth/callback` }),
      signal: AbortSignal.timeout(8000)
    });
    token = res.ok ? (await res.json()).access_token : null;
    if (!token) return fail("token");
    const auth = { authorization: `Bearer ${token}` };
    const [u, g] = await Promise.all([
      fetch(`${API}/users/@me`, { headers: auth, signal: AbortSignal.timeout(8000) }),
      fetch(`${API}/users/@me/guilds`, { headers: auth, signal: AbortSignal.timeout(8000) })
    ]);
    if (!u.ok || !g.ok) return fail("discord");
    user = await u.json(); guilds = await g.json();
  } catch { return fail("discord"); }
  // The access token is only needed once; revoke it instead of storing it.
  ctx.waitUntil(fetch(`${API}/oauth2/token/revoke`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: env.DISCORD_APPLICATION_ID, client_secret: env.DISCORD_CLIENT_SECRET, token })
  }).catch(() => {}));
  if (!/^\d{17,20}$/.test(String(user?.id)) || !Array.isArray(guilds)) return fail("discord");

  const slim = guilds.slice(0, MAX_GUILDS).map(g => ({ id: g.id, name: String(g.name).slice(0, 100), icon: g.icon || null, owner: !!g.owner, perms: String(g.permissions || "0") }));
  const sessionId = randomToken(32);
  const hash = await sha256(sessionId);
  const ts = now();
  try {
    await batch(env.DB, [
      env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(ts),
      env.DB.prepare("DELETE FROM sessions WHERE discord_user_id = ? AND token_hash NOT IN (SELECT token_hash FROM sessions WHERE discord_user_id = ? ORDER BY created_at DESC LIMIT 4)").bind(user.id, user.id),
      env.DB.prepare("INSERT INTO sessions (token_hash, discord_user_id, username, avatar, csrf, guilds, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .bind(hash, user.id, String(user.global_name || user.username || "user").slice(0, 80), user.avatar || null, randomToken(24), JSON.stringify(slim), ts, ts + SESSION_TTL)
    ]);
  } catch (error) { console.error("[auth] session save failed", error?.detail || error); return fail("db"); }
  return redirect("/", clear, cookie(SESSION_COOKIE, sessionId, SESSION_TTL));
}

// Returns the session or null. Cached 30s per isolate to avoid a D1 read on every API call.
export async function getSession(request, env) {
  const id = cookies(request)[SESSION_COOKIE];
  if (!id || id.length > 100) return null;
  const hash = await sha256(id);
  const row = await memo(`sess:${hash}`, 30_000, () => first(env.DB, "SELECT * FROM sessions WHERE token_hash = ?", hash));
  if (!row || Number(row.expires_at) <= now()) return null;
  let guilds = [];
  try { guilds = JSON.parse(row.guilds); } catch { /* empty */ }
  return { hash, userId: row.discord_user_id, username: row.username, avatar: row.avatar, csrf: row.csrf, guilds };
}

export async function logout(request, env) {
  const id = cookies(request)[SESSION_COOKIE];
  if (id) {
    const hash = await sha256(id);
    forget(`sess:${hash}`);
    await exec(env.DB, "DELETE FROM sessions WHERE token_hash = ?", hash).catch(() => {});
  }
  return new Response(JSON.stringify({ ok: true }), { headers: { ...HEADERS, "content-type": "application/json", "set-cookie": cookie(SESSION_COOKIE, "", 0) } });
}
