import { getGroup, getGroupRoles } from "./roblox.js";
import { discordApi, getRoleContext, roleProblem } from "./discord.js";
import { bulkUpsertRankBinds, MAX_ROLES_PER_BIND } from "./binds.js";
import { syncMember } from "./sync.js";
import { all, first, DbError } from "./db.js";
import { forget } from "./cache.js";
import { UserError } from "./util.js";
import { makeEmbed } from "./embeds.js";

const MAX_GUILD_ROLES = 250; // Discord's per-server role cap (@everyone counts)
const SUBREQUEST_BUDGET = 45; // the free plan allows 50 outbound requests per invocation; raise this on a paid plan
const BASE_SUBREQUESTS = 12; // group + roles + role context + refresh + reorder + two reply edits, with headroom
const MAX_CREATES = SUBREQUEST_BUDGET - BASE_SUBREQUESTS; // roles created per run; re-running continues where it stopped
const SLOW_FROM = 15; // 15+ new roles are created one at a time with a pause so Discord doesn't throttle the bot
const CREATE_DELAY_MS = 300;
const CREATE_DEADLINE_MS = 17000; // the deferred work is cut off at 25s (commands.js), so stop creating well before that
const SYNC_DEADLINE_MS = 21000;
const SYNC_COST = 6; // rough outbound requests per member sync: member + Roblox groups + a few role changes
const PREVIEW = 8;
const AUDIT = { "X-Audit-Log-Reason": "RoVerify group import" };
const STOPPED = {
  time: "I ran out of time",
  rate: "Discord rate-limited me",
  perm: "Discord refused to create roles (check my Manage Roles permission)",
  limit: "the server hit Discord's 250-role limit",
  errors: "Discord kept returning errors",
  batch: `one run creates at most ${MAX_CREATES} roles`
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const running = new Set(); // best effort, per isolate: stops a double-click from creating every role twice

// ---- Pure steps ---------------------------------------------------------------------

// Discord role names are 1-100 characters.
export const discordRoleName = role =>
  Array.from(String(role.name ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim()).slice(0, 100).join("") || `Rank ${role.rank}`;

// Highest rank first, so the Discord hierarchy (and bind priority) follows the group's.
export function planImport(robloxRoles, { includeGuest = false } = {}) {
  return robloxRoles
    .filter(role => Number.isInteger(role.rank) && (includeGuest || role.rank > 0))
    .sort((a, b) => b.rank - a.rank || a.id - b.id)
    .map(role => ({ robloxRoleId: role.id, roleName: role.name, roleRank: role.rank, memberCount: role.memberCount || 0, discordName: discordRoleName(role) }));
}

// Exact-name match against the server's roles. Skips @everyone and bot/integration-managed roles (they can't be assigned).
// Duplicate names: prefer one the bot can actually assign.
export function matchExisting(plan, rc, guildId) {
  const byName = new Map();
  for (const role of rc.byId.values()) {
    if (role.id === guildId || role.managed) continue;
    byName.set(role.name, [...(byName.get(role.name) ?? []), role]);
  }
  for (const entry of plan) {
    const list = byName.get(entry.discordName);
    entry.role = list ? list.find(role => !roleProblem(rc, guildId, role.id)) ?? list[0] : null;
    entry.matched = !!entry.role;
  }
  return plan;
}

// ---- Discord writes -----------------------------------------------------------------

async function createRole(env, guildId, name, canWait) {
  const body = JSON.stringify({ name, permissions: "0", hoist: false, mentionable: false });
  try {
    return await discordApi(env, `/guilds/${guildId}/roles`, { method: "POST", body, headers: AUDIT });
  } catch (error) {
    const wait = Math.min(5, error.retryAfter || 1) * 1000;
    if (error.status !== 429 || !canWait(wait)) throw error;
    await sleep(wait); // one polite retry, then give up and report
    return await discordApi(env, `/guilds/${guildId}/roles`, { method: "POST", body, headers: AUDIT });
  }
}

// Sequential on purpose. Creating highest rank first puts later (lower) roles below earlier ones.
async function createRoles(env, guildId, missing, { startedAt, limit }) {
  const made = new Map();
  const failed = [];
  let attempts = 0;
  let stopped = null;
  const unique = [...new Set(missing.map(entry => entry.discordName))];
  const slow = unique.length >= SLOW_FROM;
  for (const name of unique) {
    if (made.size >= limit.count) { stopped = limit.reason; break; }
    if (Date.now() - startedAt > CREATE_DEADLINE_MS) { stopped = "time"; break; }
    if (slow && attempts) await sleep(CREATE_DELAY_MS);
    attempts++;
    try {
      made.set(name, await createRole(env, guildId, name, wait => Date.now() + wait - startedAt < CREATE_DEADLINE_MS));
    } catch (error) {
      if (!(error instanceof UserError)) throw error;
      if (error.status === 429) { stopped = "rate"; break; }
      if (error.status === 403) { stopped = "perm"; break; }
      if (error.discordCode === 30005) { stopped = "limit"; break; }
      failed.push(name);
      if (failed.length >= 3) { stopped = "errors"; break; }
    }
  }
  for (const entry of missing) entry.role = made.get(entry.discordName) ?? null;
  return { created: made.size, attempts, failed, stopped };
}

// Re-reads the server's roles (positions moved while creating) and recomputes the bot's own standing.
async function refreshContext(env, guildId, rc) {
  forget(`dc:rc:${guildId}`);
  const roles = await discordApi(env, `/guilds/${guildId}/roles`);
  if (!Array.isArray(roles)) throw new UserError("Discord returned an unexpected response. Please try again.");
  const byId = new Map(roles.map(role => [role.id, role]));
  return { ...rc, byId, botTop: Math.max(0, ...[...rc.botRoleIds].map(id => byId.get(id)?.position ?? 0)) };
}

// Hands the highest rank the highest of the positions these roles already occupy, and so on down. Only the imported
// roles trade places with each other; every other role in the server keeps its position.
async function orderRoles(env, guildId, rc, ids) {
  if (ids.length < 2) return 0;
  const slots = ids.map(id => rc.byId.get(id).position).sort((a, b) => b - a);
  const moves = ids.map((id, index) => ({ id, position: slots[index] })).filter(move => rc.byId.get(move.id).position !== move.position);
  if (!moves.length) return 0;
  await discordApi(env, `/guilds/${guildId}/roles`, { method: "PATCH", body: JSON.stringify(moves), headers: AUDIT });
  forget(`dc:rc:${guildId}`);
  return moves.length;
}

// ---- Optional partial sync ----------------------------------------------------------

// A Worker request can only make so many outbound calls, so this syncs as many members as fit and reports the rest.
// Members are the ones who have already synced in this server (the bot cannot list a server's members).
async function syncSome(env, guildId, { spent, startedAt }) {
  const total = Number((await first(env.DB, "SELECT COUNT(*) AS n FROM guild_members WHERE guild_id = ?", guildId))?.n) || 0;
  const out = { total, attempted: 0, changed: 0, failed: 0, remaining: total, note: null };
  if (!total) { out.note = "No members have synced in this server yet, so there was nobody to update."; return out; }
  const afford = Math.floor((SUBREQUEST_BUDGET - spent - 3) / SYNC_COST); // 3 = role context reload for the first member
  if (afford < 1) { out.note = "This import used up the request's capacity."; return out; }
  const rows = await all(env.DB, "SELECT discord_user_id FROM guild_members WHERE guild_id = ? ORDER BY last_sync_at LIMIT ?", guildId, afford);
  for (const row of rows) {
    if (Date.now() - startedAt > SYNC_DEADLINE_MS) break;
    out.attempted++;
    try {
      const result = await syncMember(env, guildId, row.discord_user_id, { kind: "bulk" });
      if (result.added.length || result.removed.length) out.changed++;
    } catch (error) {
      if (!(error instanceof UserError) || error instanceof DbError) throw error;
      out.failed++;
      if (/rate-limiting/i.test(error.message)) break;
    }
  }
  out.remaining = Math.max(0, total - out.attempted);
  return out;
}

// ---- Entry point --------------------------------------------------------------------

// onProgress(result) is awaited once, before the optional member sync, so the admin sees the import result while members sync.
export async function importGroupRanks(env, guildId, groupId, { includeGuest = false, syncExisting = false } = {}, { onProgress } = {}) {
  if (running.has(guildId)) throw new UserError("An import is already running for this server. Wait for it to finish.");
  running.add(guildId);
  try { return await run(env, guildId, groupId, { includeGuest, syncExisting }, onProgress); }
  finally { running.delete(guildId); }
}

async function run(env, guildId, groupId, { includeGuest, syncExisting }, onProgress) {
  const startedAt = Date.now();
  const group = await getGroup(groupId);
  forget(`rb:roles:${groupId}`); // always import the group's current ranks, not a cached copy
  const plan = planImport(await getGroupRoles(groupId), { includeGuest });
  if (!plan.length) throw new UserError(`**${group.name}** has no ranks to import${includeGuest ? "" : " (only the Guest rank, which is skipped unless you set include_guest)"}.`);

  const rc = await getRoleContext(env, guildId);
  if (!rc.canManageRoles) throw new UserError("I don't have the **Manage Roles** permission. Give it to my role in Server Settings → Roles, then run this again.");
  matchExisting(plan, rc, guildId);

  const missing = plan.filter(entry => !entry.role);
  const needed = new Set(missing.map(entry => entry.discordName)).size;
  const room = Math.max(0, MAX_GUILD_ROLES - rc.byId.size);
  const limit = { count: Math.min(room, MAX_CREATES), reason: room <= MAX_CREATES ? "limit" : "batch" };
  const made = needed ? await createRoles(env, guildId, missing, { startedAt, limit }) : { created: 0, attempts: 0, failed: [], stopped: null };
  const unresolved = plan.filter(entry => !entry.role);

  const view = made.created ? await refreshContext(env, guildId, rc) : rc;
  const resolved = plan.filter(entry => entry.role);
  const warnings = [];
  if (made.stopped && unresolved.length) warnings.push(`${unresolved.length} rank(s) got no Discord role because ${STOPPED[made.stopped]}. ${made.stopped === "limit" ? "Delete unused roles, then run this again." : "Run the command again to continue."}`);
  if (made.failed.length) warnings.push(`Discord refused to create: ${made.failed.slice(0, 5).join(", ")}.`);
  if (!resolved.length) throw new UserError(`I couldn't create any Discord roles because ${STOPPED[made.stopped] ?? "Discord returned errors"}. Nothing was bound.`);

  // Binds are saved for every rank that has a role, in one batch.
  const saved = await bulkUpsertRankBinds(env, guildId, group, resolved.map(entry => ({
    robloxRoleId: entry.robloxRoleId, roleName: entry.roleName, roleRank: entry.roleRank, discordRoleId: entry.role.id })));
  const status = new Map(saved.map(entry => [entry.robloxRoleId, entry.status]));
  for (const entry of plan) entry.status = status.get(entry.robloxRoleId) ?? "no-role";
  const blocked = plan.filter(entry => entry.status === "limit" || entry.status === "full");
  if (blocked.some(entry => entry.status === "limit")) warnings.push("This server reached the bind limit, so some ranks were not saved. Remove unused binds on the dashboard and run this again.");
  if (blocked.some(entry => entry.status === "full")) warnings.push(`Some existing Rankbinds already hold ${MAX_ROLES_PER_BIND} Discord roles, so the new role was not added to them.`);

  // Hierarchy: my own role has to sit above every role I assign, then the roles are put in rank order.
  const high = resolved.filter(entry => (view.byId.get(entry.role.id)?.position ?? 0) >= view.botTop);
  let moved = 0;
  if (high.length) {
    const names = [...new Set(high.map(entry => `<@&${entry.role.id}>`))].slice(0, 5).join(" ");
    warnings.push(`My role is not above ${high.length} imported role(s) (${names}). Drag my role above them in Server Settings → Roles, or I can't assign them.`);
  } else {
    try { moved = await orderRoles(env, guildId, view, [...new Set(resolved.map(entry => entry.role.id))]); }
    catch (error) {
      if (!(error instanceof UserError)) throw error;
      warnings.push(`I couldn't put the roles in rank order (${error.message}). Drag them into order in Server Settings → Roles.`);
    }
  }
  if (includeGuest && plan.some(entry => entry.roleRank === 0)) warnings.push("Guest (rank 0) is imported as asked, but Roblox only lists real members, so that bind normally never matches anyone.");
  forget(`dc:rc:${guildId}`);

  const counts = { created: made.created, matched: plan.filter(entry => entry.matched).length, unresolved: unresolved.length,
    bound: plan.filter(entry => ["created", "updated", "unchanged"].includes(entry.status)).length,
    binds: Object.fromEntries(["created", "updated", "unchanged"].map(key => [key, plan.filter(entry => entry.status === key).length])) };
  const result = { group, plan, counts, moved, warnings, sync: null, syncing: syncExisting };
  if (!syncExisting) return result;

  await onProgress?.(result);
  const spent = 5 + made.attempts + (made.created ? 1 : 0) + (moved ? 1 : 0) + 1;
  result.syncing = false;
  result.sync = await syncSome(env, guildId, { spent, startedAt });
  return result;
}

// ---- Summary embed ------------------------------------------------------------------

const clip = (text, max) => { const chars = Array.from(String(text)); return chars.length > max ? chars.slice(0, max - 1).join("") + "…" : String(text); };

export function importEmbed(base, { group, plan, counts, moved, warnings, sync, syncing }) {
  const shown = plan.filter(entry => ["created", "updated", "unchanged"].includes(entry.status));
  const lines = shown.slice(0, PREVIEW).map(entry =>
    `• <@&${entry.role.id}> ← **${clip(entry.roleName, 40)}** · rank ${entry.roleRank} · ${entry.memberCount} member${entry.memberCount === 1 ? "" : "s"}`);
  if (shown.length > PREVIEW) lines.push(`…and ${shown.length - PREVIEW} more (see **/group list**).`);
  const { binds } = counts;
  const fields = [
    { name: "Discord roles", value: `✅ Created: **${counts.created}**\n🔁 Matched existing: **${counts.matched}**${counts.unresolved ? `\n⏭️ Not created: **${counts.unresolved}**` : ""}`, inline: true },
    { name: "Binds", value: `🆕 New: **${binds.created}**\n✏️ Updated: **${binds.updated}**\n➖ Already set: **${binds.unchanged}**`, inline: true },
    { name: "Bound ranks (highest first)", value: lines.join("\n") }
  ];
  if (moved) fields.push({ name: "Hierarchy", value: `Moved ${moved} role${moved === 1 ? "" : "s"} so the order matches the group's ranks.` });
  if (syncing) fields.push({ name: "Member sync", value: "🔄 Syncing members now…" });
  if (sync) {
    const done = sync.attempted ? `Synced **${sync.attempted}** of **${sync.total}** members (${sync.changed} changed${sync.failed ? `, ${sync.failed} couldn't be synced` : ""}).` : sync.note;
    const rest = sync.remaining && sync.attempted ? `\n${sync.remaining} left: use **Sync everyone** on the dashboard (Members) to finish; it continues in small batches.` : sync.remaining && sync.total ? "\nUse **Sync everyone** on the dashboard (Members) to update them." : "";
    fields.push({ name: "Member sync", value: done + rest });
  }
  if (warnings.length) fields.push({ name: "⚠️ Needs attention", value: warnings.slice(0, 6).map(line => `• ${line}`).join("\n") });
  return makeEmbed(base, {
    title: warnings.length ? "⚠️ Group imported with warnings" : "📥 Group imported", color: warnings.length ? "warn" : "success",
    url: `https://www.roblox.com/groups/${group.id}`,
    description: `**${clip(group.name, 100)}** · ${plan.length} rank${plan.length === 1 ? "" : "s"} processed.`,
    fields, footer: "Binds use Roblox role IDs. Running this again is safe: it never duplicates roles or binds."
  });
}
