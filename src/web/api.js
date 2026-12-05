import { all, first, batch, DbError } from "../lib/db.js";
import { UserError, HttpError, isSnowflake } from "../lib/util.js";
import { rateLimit, forget } from "../lib/cache.js";
import { getSession, baseUrl } from "./auth.js";
import { getManageAccess, getRoleContext, roleProblem, getBotGuildIds } from "../lib/discord.js";
import { getGroup, getGroupRoles, getHeadshots, parseRobloxId } from "../lib/roblox.js";
import { listAccounts, startVerification, confirmVerification, removeAccount, setActiveAccount } from "../lib/accounts.js";
import { bindsStmt, settingsStmt, toBind, toSettings, prepareBind, createBind, updateBind, deleteBind, reorderBinds, saveSettings, getSettings } from "../lib/binds.js";
import { syncMember } from "../lib/sync.js";

const MAX_BODY = 10_000;
const PAGE = 20;
const BULK_BATCH = 3; // keeps one request well under the free plan's 50-subrequest cap
const HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff", "x-frame-options": "DENY", "referrer-policy": "no-referrer" };
const json = (data, status = 200, extra = {}) => Response.json(data, { status, headers: { ...HEADERS, ...extra } });
const MANAGE_BITS = 0x28n; // Administrator | Manage Server

function limit(key, max, windowMs = 60_000) {
  const wait = rateLimit(key, max, windowMs);
  if (wait) { const e = new HttpError("Too many requests. Slow down a little.", 429); e.retryAfter = wait; throw e; }
}

async function readBody(request) {
  const text = await request.text();
  if (text.length > MAX_BODY) throw new HttpError("Request too large.", 413);
  if (!text) return {};
  try { return JSON.parse(text); } catch { throw new HttpError("Invalid JSON.", 400); }
}

// Server-side check on every guild route. `manage` re-verifies live with Discord; the login snapshot is only used to reject strangers cheaply.
async function guildAccess(env, session, gid, manage) {
  if (!isSnowflake(gid)) throw new HttpError("Unknown server.", 404);
  const snapshot = session.guilds.find(g => g.id === gid);
  if (!snapshot) throw new HttpError("You are not in that server. Log in again to refresh your server list.", 403);
  const access = await getManageAccess(env, gid, session.userId);
  if (!access.member) throw new HttpError("You are not a member of that server.", 403);
  if (manage && !access.manage) throw new HttpError("You need the Manage Server permission in that server.", 403);
  return snapshot;
}

const snowflakeParam = (value, label) => { if (!isSnowflake(value)) throw new HttpError(`Invalid ${label}.`); return String(value); };
const likeEscape = text => text.replace(/[\\%_]/g, c => `\\${c}`);

function resultJson(r) {
  return { account: r.account, report: r.report, added: r.added, removed: r.removed, problems: r.problems, nickname: r.nickname, bypassed: r.bypassed, status: r.status, dryRun: r.dryRun };
}

export async function handleApi(request, env, ctx, url) {
  try {
    const session = await getSession(request, env);
    if (!session) return json({ error: "Not logged in." }, 401);
    const method = request.method;
    const path = url.pathname.replace(/\/+$/, "");
    const write = method !== "GET";

    if (write) {
      if (!["POST", "PUT", "DELETE"].includes(method)) throw new HttpError("Method not allowed.", 405);
      if (request.headers.get("origin") !== baseUrl(env, request)) throw new HttpError("Bad origin.", 403);
      if (request.headers.get("x-csrf-token") !== session.csrf) throw new HttpError("Session check failed. Reload the page.", 403);
    }
    limit(`${write ? "w" : "r"}:${session.userId}`, write ? 40 : 150);
    const body = write && method !== "DELETE" ? await readBody(request) : {};
    let m;

    if (path === "/api/me" && method === "GET") {
      return json({ user: { id: session.userId, name: session.username, avatar: session.avatar }, csrf: session.csrf, appId: env.DISCORD_APPLICATION_ID });
    }

    if (path === "/api/guilds" && method === "GET") {
      const bot = await getBotGuildIds(env);
      const list = session.guilds
        .map(g => ({ id: g.id, name: g.name, icon: g.icon, botPresent: bot.has(g.id),
          canManage: g.owner || (BigInt(g.perms) & MANAGE_BITS) !== 0n })) // hint only; enforced live per request
        .filter(g => g.botPresent || g.canManage);
      return json({ guilds: list });
    }

    // ---- Connections (the caller's own Roblox accounts) -------------------------------
    if (path === "/api/connections" && method === "GET") {
      const gid = url.searchParams.get("guild");
      if (gid) await guildAccess(env, session, gid, false);
      const data = await listAccounts(env, session.userId, gid);
      const shots = await getHeadshots(data.rows.map(r => r.id));
      return json({
        accounts: data.rows.map(r => ({ id: r.id, username: r.username, verifiedAt: r.verified_at, headshot: shots[r.id] || null })),
        activeId: data.active?.id ?? null, selected: !!data.rows.find(r => r.active_id && r.active_id === r.id), ambiguous: data.ambiguous,
        pending: data.pending ? { username: data.pending.roblox_username, code: data.pending.code, expiresAt: data.pending.expires_at } : null
      });
    }
    if (path === "/api/connections/verify/start" && method === "POST") {
      limit(`verify:${session.userId}`, 10, 600_000);
      return json(await startVerification(env, session.userId, body.username));
    }
    if (path === "/api/connections/verify/confirm" && method === "POST") {
      limit(`verify:${session.userId}`, 10, 600_000);
      return json({ account: await confirmVerification(env, session.userId) });
    }
    if ((m = path.match(/^\/api\/connections\/(\d+)$/)) && method === "DELETE") {
      await removeAccount(env, session.userId, parseRobloxId(m[1], "Roblox ID"));
      return json({ ok: true });
    }

    // ---- Per-server routes ----------------------------------------------------------------
    if (!(m = path.match(/^\/api\/guilds\/(\d+)\/(.+)$/))) throw new HttpError("Not found.", 404);
    const gid = m[1];
    const route = m[2];

    // Member-level routes (any server member)
    if (route === "active" && method === "POST") {
      await guildAccess(env, session, gid, false);
      limit(`switch:${session.userId}`, 10);
      const { target, changed } = await setActiveAccount(env, session.userId, gid, parseRobloxId(body.robloxUserId, "Roblox ID"));
      let sync = null, syncError = null;
      try { sync = resultJson(await syncMember(env, gid, session.userId, { kind: "switch" })); }
      catch (error) { if (!(error instanceof UserError)) throw error; syncError = error.message; }
      return json({ ok: true, changed, account: target.username, sync, syncError });
    }
    if (route === "sync/me" && method === "POST") {
      await guildAccess(env, session, gid, false);
      limit(`sync:${session.userId}`, 10);
      return json(resultJson(await syncMember(env, gid, session.userId, { kind: "self" })));
    }

    // Manager-only routes
    await guildAccess(env, session, gid, true);

    if (route === "overview" && method === "GET") {
      const [b, mem, s] = await batch(env.DB, [
        bindsStmt(env.DB, gid),
        env.DB.prepare("SELECT COUNT(*) AS n, MAX(last_sync_at) AS last FROM guild_members WHERE guild_id = ?").bind(gid),
        settingsStmt(env.DB, gid)
      ]);
      const binds = (b.results || []).map(toBind);
      const rc = await getRoleContext(env, gid);
      const warnings = [];
      if (!rc.canManageRoles) warnings.push("RoVerify is missing the Manage Roles permission.");
      const seen = new Set();
      for (const bind of binds) for (const id of bind.discordRoleIds) {
        if (seen.has(id)) continue; seen.add(id);
        const p = roleProblem(rc, gid, id);
        if (p) warnings.push(`Role ${rc.byId.get(id)?.name ?? id}: ${p}.`);
      }
      return json({
        counts: { rank: binds.filter(x => x.type === "rank").length, group: binds.filter(x => x.type === "group").length, custom: binds.filter(x => x.type === "custom").length },
        members: mem.results?.[0]?.n ?? 0, lastSync: mem.results?.[0]?.last ?? null,
        settings: toSettings(s.results?.[0]), warnings: warnings.slice(0, 10), botCanManageRoles: rc.canManageRoles
      });
    }

    if (route === "roles" && method === "GET") {
      const rc = await getRoleContext(env, gid);
      const roles = [...rc.byId.values()].filter(r => r.id !== gid).sort((a, b) => b.position - a.position)
        .map(r => ({ id: r.id, name: r.name, color: r.color ? `#${r.color.toString(16).padStart(6, "0")}` : null, problem: roleProblem(rc, gid, r.id) }));
      return json({ roles });
    }

    // Groups registered for THIS server (/group add, or saved from a bind). Read from guild_groups, scoped by guild_id.
    if (route === "groups" && method === "GET") {
      const rows = await all(env.DB, "SELECT group_id, group_name FROM guild_groups WHERE guild_id = ? ORDER BY group_name", gid);
      return json({ groups: rows.map(r => ({ id: r.group_id, name: r.group_name })) });
    }

    if ((m = route.match(/^groups\/(\d+)$/)) && method === "GET") {
      limit(`rbx:${session.userId}`, 20);
      const groupId = parseRobloxId(m[1], "Group ID");
      const refresh = url.searchParams.get("refresh") === "1";
      if (refresh) { // "Load roles" button: drop the 10-minute Roblox cache so the roles below are fetched live
        limit(`rbx-refresh:${session.userId}`, 10);
        forget(`rb:group:${groupId}`); forget(`rb:roles:${groupId}`);
      }
      const [group, roles, configured] = await Promise.all([getGroup(groupId), getGroupRoles(groupId),
        first(env.DB, "SELECT 1 AS ok FROM guild_groups WHERE guild_id = ? AND group_id = ?", gid, groupId)]);
      return json({ id: group.id, name: group.name, configured: !!configured, refreshed: refresh, roles: [...roles].sort((a, b) => a.rank - b.rank) });
    }

    if (route === "binds" && method === "GET") {
      return json({ binds: (await all(env.DB, "SELECT * FROM binds WHERE guild_id = ? ORDER BY priority, id", gid)).map(toBind) });
    }
    if (route === "binds" && method === "POST") {
      limit(`rbx:${session.userId}`, 20);
      return json({ id: await createBind(env, gid, await prepareBind(env, gid, body)) }, 201);
    }
    if (route === "binds/reorder" && method === "POST") {
      await reorderBinds(env, gid, body.ids);
      return json({ ok: true });
    }
    if ((m = route.match(/^binds\/(\d+)$/)) && method === "PUT") {
      limit(`rbx:${session.userId}`, 20);
      await updateBind(env, gid, Number(m[1]), await prepareBind(env, gid, body));
      return json({ ok: true });
    }
    if ((m = route.match(/^binds\/(\d+)$/)) && method === "DELETE") {
      await deleteBind(env, gid, Number(m[1]));
      return json({ ok: true });
    }

    if (route === "settings" && method === "GET") return json(await getSettings(env, gid));
    if (route === "settings" && method === "PUT") return json(await saveSettings(env, gid, body));

    if (route === "members" && method === "GET") {
      const q = (url.searchParams.get("q") || "").trim().slice(0, 40);
      const page = Math.min(500, Math.max(0, parseInt(url.searchParams.get("page") || "0", 10) || 0));
      const like = `%${likeEscape(q)}%`;
      const rows = await all(env.DB, `SELECT discord_user_id, discord_name, roblox_user_id, roblox_username, last_sync_at, last_status
        FROM guild_members WHERE guild_id = ? AND (? = '' OR roblox_username LIKE ? ESCAPE '\\' OR discord_name LIKE ? ESCAPE '\\' OR discord_user_id = ?)
        ORDER BY last_sync_at DESC, discord_user_id LIMIT ? OFFSET ?`, gid, q, like, like, q, PAGE + 1, page * PAGE);
      return json({ members: rows.slice(0, PAGE).map(r => ({ userId: r.discord_user_id, name: r.discord_name, robloxId: r.roblox_user_id, robloxName: r.roblox_username, lastSync: r.last_sync_at, status: r.last_status })),
        hasMore: rows.length > PAGE, page });
    }

    if ((route === "sync/preview" || route === "sync/member") && method === "POST") {
      limit(`sync-admin:${session.userId}`, 30);
      const target = snowflakeParam(body.userId, "Discord user ID");
      const result = await syncMember(env, gid, target, { kind: "admin", dryRun: route === "sync/preview" });
      return json(resultJson(result));
    }

    if (route === "sync/bulk" && method === "POST") {
      limit(`bulk:${session.userId}`, 40);
      const cursor = body.cursor ? snowflakeParam(body.cursor, "cursor") : "0";
      const { syncCooldown } = await getSettings(env, gid);
      const skipBefore = Math.floor(Date.now() / 1000) - Math.max(syncCooldown, 300); // skip anyone synced in the last 5+ minutes
      const rows = await all(env.DB, `SELECT discord_user_id, discord_name FROM guild_members
        WHERE guild_id = ? AND discord_user_id > ? AND last_sync_at <= ? ORDER BY discord_user_id LIMIT ?`, gid, cursor, skipBefore, BULK_BATCH);
      const processed = [];
      let stopped = false;
      for (const row of rows) {
        try {
          const r = await syncMember(env, gid, row.discord_user_id, { kind: "bulk" });
          processed.push({ userId: row.discord_user_id, name: row.discord_name, status: r.status, added: r.added.length, removed: r.removed.length, note: r.problems[0] || null });
        } catch (error) {
          if (!(error instanceof UserError) || error instanceof DbError) throw error;
          processed.push({ userId: row.discord_user_id, name: row.discord_name, status: "error", added: 0, removed: 0, note: error.message });
          if (/rate-limiting/i.test(error.message)) { stopped = true; break; }
        }
      }
      const last = processed.length ? processed[processed.length - 1].userId : cursor;
      return json({ processed, cursor: last, done: !stopped && rows.length < BULK_BATCH, rateLimited: stopped });
    }

    throw new HttpError("Not found.", 404);
  } catch (error) {
    if (error instanceof HttpError) return json({ error: error.message }, error.status, error.retryAfter ? { "retry-after": String(error.retryAfter) } : {});
    if (error instanceof UserError) return json({ error: error.message }, error instanceof DbError ? 503 : 400);
    console.error("[api]", error?.detail || error);
    return json({ error: "Something went wrong. Please try again." }, 500);
  }
}
