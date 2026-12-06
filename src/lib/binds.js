import { all, first, batch, exec, DbError } from "./db.js";
import { UserError, isSnowflake } from "./util.js";
import { getGroup, getGroupRoles, parseRobloxId } from "./roblox.js";
import { getRoleContext, roleProblem } from "./discord.js";
import { memo, forget } from "./cache.js";

export const MAX_BINDS = 250;
export const MAX_ROLES_PER_BIND = 25;
export const MAX_CONDITIONS = 5;
const KINDS = ["member", "role", "rank_gte", "rank_lte", "rank_between"];
const now = () => Math.floor(Date.now() / 1000);

// ---- Row mapping --------------------------------------------------------------

const parseJson = (text, fallback) => { try { return JSON.parse(text); } catch { return fallback; } };
export const toBind = row => ({
  id: row.id, type: row.type, priority: row.priority,
  groupId: row.group_id, groupName: row.group_name,
  robloxRoleId: row.roblox_role_id, roleName: row.role_name, roleRank: row.role_rank,
  name: row.name, matchMode: row.match_mode,
  conditions: row.conditions ? parseJson(row.conditions, []) : null,
  discordRoleIds: parseJson(row.discord_role_ids, []),
  nickname: row.nickname || null
});
export const toSettings = row => ({
  bindMode: row?.bind_mode === "highest" ? "highest" : "all",
  verifiedRoleId: row?.verified_role_id || null,
  bypassRoleId: row?.bypass_role_id || null,
  syncCooldown: Number(row?.sync_cooldown) || 60
});

export const bindsStmt = (db, guildId) => db.prepare("SELECT * FROM binds WHERE guild_id = ? ORDER BY priority, id").bind(guildId);
export const settingsStmt = (db, guildId) => db.prepare("SELECT * FROM guild_settings WHERE guild_id = ?").bind(guildId);

export async function listBinds(env, guildId) {
  return (await all(env.DB, "SELECT * FROM binds WHERE guild_id = ? ORDER BY priority, id", guildId)).map(toBind);
}

// Binds + settings in one D1 round trip, memoized 20s (invalidated on writes in this isolate).
export const getGuildConfig = (env, guildId) => memo(`cfg:${guildId}`, 20_000, async () => {
  const [b, s] = await batch(env.DB, [bindsStmt(env.DB, guildId), settingsStmt(env.DB, guildId)]);
  return { binds: (b.results || []).map(toBind), settings: toSettings(s.results?.[0]) };
});
export const invalidateConfig = guildId => forget(`cfg:${guildId}`);

// ---- Validation (pure) ----------------------------------------------------------

const intIn = (value, min, max, label) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new UserError(`${label} must be a whole number from ${min} to ${max}.`);
  return n;
};

export function parseCondition(c) {
  if (!c || typeof c !== "object" || !KINDS.includes(c.kind)) throw new UserError("Invalid condition.");
  const out = { group: parseRobloxId(c.group, "Condition group ID"), kind: c.kind, not: c.not === true };
  if (c.kind === "role") out.roleId = parseRobloxId(c.roleId, "Roblox role ID");
  if (c.kind === "rank_gte" || c.kind === "rank_lte") out.rank = intIn(c.rank, 1, 255, "Rank");
  if (c.kind === "rank_between") {
    out.rank = intIn(c.rank, 1, 255, "Minimum rank");
    out.rank2 = intIn(c.rank2, 1, 255, "Maximum rank");
    if (out.rank > out.rank2) throw new UserError("Minimum rank cannot be higher than maximum rank.");
  }
  return out;
}

export function parseBindInput(body) {
  if (!body || typeof body !== "object") throw new UserError("Invalid request.");
  if (!["rank", "group", "custom"].includes(body.type)) throw new UserError("Bind type must be rank, group or custom.");
  const roles = Array.isArray(body.discordRoleIds) ? [...new Set(body.discordRoleIds.map(String))] : [];
  if (!roles.length || roles.length > MAX_ROLES_PER_BIND || !roles.every(isSnowflake)) {
    throw new UserError(`Choose 1–${MAX_ROLES_PER_BIND} Discord roles.`);
  }
  const nickname = String(body.nickname ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (nickname.length > 60) throw new UserError("Nickname must be 60 characters or fewer.");
  const out = { type: body.type, discordRoleIds: roles, nickname: nickname || null, groupId: null, robloxRoleId: null, name: null, matchMode: "all", conditions: null };
  if (out.type === "rank" || out.type === "group") out.groupId = parseRobloxId(body.groupId, "Group ID");
  if (out.type === "rank") out.robloxRoleId = parseRobloxId(body.robloxRoleId, "Roblox role ID");
  if (out.type === "custom") {
    out.name = String(body.name ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim();
    if (!out.name || out.name.length > 40) throw new UserError("Custombind name must be 1–40 characters.");
    out.matchMode = body.matchMode === "any" ? "any" : "all";
    if (!Array.isArray(body.conditions) || !body.conditions.length || body.conditions.length > MAX_CONDITIONS) {
      throw new UserError(`Add 1–${MAX_CONDITIONS} conditions.`);
    }
    out.conditions = body.conditions.map(parseCondition);
  }
  return out;
}

// ---- Matching (pure) --------------------------------------------------------------

export function conditionMatches(cond, memberships) {
  const m = memberships.get(cond.group);
  let result = false;
  if (m) {
    if (cond.kind === "member") result = true;
    else if (cond.kind === "role") result = m.roleId === cond.roleId;
    else if (cond.kind === "rank_gte") result = m.rank >= cond.rank;
    else if (cond.kind === "rank_lte") result = m.rank <= cond.rank;
    else if (cond.kind === "rank_between") result = m.rank >= cond.rank && m.rank <= cond.rank2;
  }
  return cond.not ? !result : result;
}

export function bindMatches(bind, memberships) {
  if (bind.type === "group") return memberships.has(bind.groupId);
  if (bind.type === "rank") return memberships.get(bind.groupId)?.roleId === bind.robloxRoleId;
  const test = c => conditionMatches(c, memberships);
  return bind.matchMode === "any" ? bind.conditions.some(test) : bind.conditions.every(test);
}

// Nickname templates: {roblox} = Roblox username, {name} = Discord account name (never the current nickname, so it cannot stack).
export function renderNickname(template, { roblox, name }) {
  if (!template) return null;
  const text = String(template).replaceAll("{roblox}", roblox ?? "").replaceAll("{name}", name ?? "").trim();
  return Array.from(text).slice(0, 32).join("").trim() || null;
}

export const bindLabel = bind =>
  bind.type === "rank" ? `Rankbind ${bind.groupName ?? bind.groupId} › ${bind.roleName ?? bind.robloxRoleId}`
  : bind.type === "group" ? `Groupbind ${bind.groupName ?? bind.groupId}`
  : `Custombind ${bind.name}`;

// ---- Preparation (Roblox + Discord validation) -------------------------------------

export async function prepareBind(env, guildId, input) {
  const b = parseBindInput(input);
  const rc = await getRoleContext(env, guildId);
  for (const id of b.discordRoleIds) {
    const problem = roleProblem(rc, guildId, id);
    if (problem) throw new UserError(`Role ${rc.byId.get(id)?.name ?? id}: ${problem}.`);
  }
  b.groupName = null; b.roleName = null; b.roleRank = null;
  if (b.type === "rank" || b.type === "group") {
    const group = await getGroup(b.groupId);
    b.groupName = group.name;
    if (b.type === "rank") {
      const role = (await getGroupRoles(b.groupId)).find(r => r.id === b.robloxRoleId);
      if (!role) throw new UserError(`That Roblox role ID was not found in group ${b.groupId}.`);
      b.roleName = role.name; b.roleRank = role.rank;
    }
  } else {
    const names = new Map();
    for (const gid of new Set(b.conditions.map(c => c.group))) names.set(gid, (await getGroup(gid)).name);
    for (const c of b.conditions) {
      c.groupName = names.get(c.group);
      if (c.kind === "role") {
        const role = (await getGroupRoles(c.group)).find(r => r.id === c.roleId);
        if (!role) throw new UserError(`Role ID ${c.roleId} was not found in group ${c.group}.`);
        c.roleName = role.name;
      }
    }
  }
  return b;
}

// ---- Writes -------------------------------------------------------------------------

const DUPLICATE = {
  rank: "A Rankbind for that group role already exists. Edit it instead.",
  group: "A Groupbind for that group already exists. Edit it instead.",
  custom: "A Custombind with that name already exists."
};
const bindValues = b => [b.groupId, b.groupName, b.robloxRoleId, b.roleName, b.roleRank, b.name, b.matchMode,
  b.conditions ? JSON.stringify(b.conditions) : null, JSON.stringify(b.discordRoleIds), b.nickname ?? null];

export async function createBind(env, guildId, b) {
  const ts = now();
  const statements = [];
  if (b.groupId) {
    statements.push(env.DB.prepare(`INSERT INTO guild_groups (guild_id, group_id, group_name) VALUES (?, ?, ?)
      ON CONFLICT(guild_id, group_id) DO UPDATE SET group_name = excluded.group_name WHERE guild_groups.group_name <> excluded.group_name`)
      .bind(guildId, b.groupId, b.groupName));
  }
  // Atomic cap on binds per server: HAVING filters the single aggregate row.
  statements.push(env.DB.prepare(`INSERT INTO binds (guild_id, type, priority, group_id, group_name, roblox_role_id, role_name, role_rank,
      name, match_mode, conditions, discord_role_ids, nickname, created_at, updated_at)
    SELECT ?, ?, COALESCE(MAX(priority), 0) + 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM binds WHERE guild_id = ? HAVING COUNT(*) < ?`)
    .bind(guildId, b.type, ...bindValues(b), ts, ts, guildId, MAX_BINDS));
  let results;
  try { results = await batch(env.DB, statements); }
  catch (error) { if (error instanceof DbError && error.unique) throw new UserError(DUPLICATE[b.type]); throw error; }
  const meta = results[results.length - 1].meta;
  if (!meta.changes) throw new UserError(`This server reached the limit of ${MAX_BINDS} binds.`);
  invalidateConfig(guildId);
  return meta.last_row_id;
}

// Bulk Rankbind upsert for /group import: ONE atomic D1 batch. `entries` ({ robloxRoleId, roleName, roleRank, discordRoleId })
// arrive highest rank first, so new binds get ascending priority (that is what "highest" priority mode relies on).
// An existing Rankbind is never replaced: the Discord role is added to it (like /group bind does) and its names are refreshed.
// Returns the entries with a `status`: created | updated | unchanged | full (already at the per-bind role cap) | limit (server bind cap).
export async function bulkUpsertRankBinds(env, guildId, group, entries) {
  const current = await listBinds(env, guildId);
  const existing = new Map(current.filter(b => b.type === "rank" && b.groupId === group.id).map(b => [b.robloxRoleId, b]));
  let room = MAX_BINDS - current.length;
  const ts = now();
  const statements = [env.DB.prepare(`INSERT INTO guild_groups (guild_id, group_id, group_name) VALUES (?, ?, ?)
    ON CONFLICT(guild_id, group_id) DO UPDATE SET group_name = excluded.group_name WHERE guild_groups.group_name <> excluded.group_name`)
    .bind(guildId, group.id, group.name)];
  const out = [];
  for (const entry of entries) {
    const bind = existing.get(entry.robloxRoleId);
    if (bind) {
      const ids = bind.discordRoleIds.includes(entry.discordRoleId) ? bind.discordRoleIds : [...bind.discordRoleIds, entry.discordRoleId];
      if (ids.length > MAX_ROLES_PER_BIND) { out.push({ ...entry, status: "full" }); continue; }
      const same = ids.length === bind.discordRoleIds.length && bind.groupName === group.name && bind.roleName === entry.roleName && bind.roleRank === entry.roleRank;
      if (same) { out.push({ ...entry, status: "unchanged" }); continue; } // unchanged rows are not rewritten
      statements.push(env.DB.prepare(`UPDATE binds SET group_name = ?, role_name = ?, role_rank = ?, discord_role_ids = ?, updated_at = ?
        WHERE id = ? AND guild_id = ? AND type = 'rank'`).bind(group.name, entry.roleName, entry.roleRank, JSON.stringify(ids), ts, bind.id, guildId));
      out.push({ ...entry, status: "updated" });
    } else if (room <= 0) {
      out.push({ ...entry, status: "limit" });
    } else {
      room--;
      // Same atomic cap as createBind: HAVING filters the single aggregate row once the server is at MAX_BINDS.
      statements.push(env.DB.prepare(`INSERT INTO binds (guild_id, type, priority, group_id, group_name, roblox_role_id, role_name, role_rank,
          name, match_mode, conditions, discord_role_ids, created_at, updated_at)
        SELECT ?, 'rank', COALESCE(MAX(priority), 0) + 1, ?, ?, ?, ?, ?, NULL, 'all', NULL, ?, ?, ? FROM binds WHERE guild_id = ? HAVING COUNT(*) < ?`)
        .bind(guildId, group.id, group.name, entry.robloxRoleId, entry.roleName, entry.roleRank, JSON.stringify([entry.discordRoleId]), ts, ts, guildId, MAX_BINDS));
      out.push({ ...entry, status: "created", at: statements.length - 1 });
    }
  }
  let results;
  try { results = await batch(env.DB, statements); }
  catch (error) {
    if (error instanceof DbError && error.unique) throw new UserError("Binds changed while I was importing. Nothing was saved; please run the command again.");
    throw error;
  }
  invalidateConfig(guildId);
  return out.map(({ at, ...entry }) => (at !== undefined && !results[at].meta.changes ? { ...entry, status: "limit" } : entry));
}

export async function updateBind(env, guildId, id, b) {
  const ts = now();
  const statements = [];
  if (b.groupId) {
    statements.push(env.DB.prepare(`INSERT INTO guild_groups (guild_id, group_id, group_name) VALUES (?, ?, ?)
      ON CONFLICT(guild_id, group_id) DO UPDATE SET group_name = excluded.group_name WHERE guild_groups.group_name <> excluded.group_name`)
      .bind(guildId, b.groupId, b.groupName));
  }
  statements.push(env.DB.prepare(`UPDATE binds SET group_id = ?, group_name = ?, roblox_role_id = ?, role_name = ?, role_rank = ?,
      name = ?, match_mode = ?, conditions = ?, discord_role_ids = ?, nickname = ?, updated_at = ? WHERE id = ? AND guild_id = ? AND type = ?`)
    .bind(...bindValues(b), ts, id, guildId, b.type));
  let results;
  try { results = await batch(env.DB, statements); }
  catch (error) { if (error instanceof DbError && error.unique) throw new UserError(DUPLICATE[b.type]); throw error; }
  if (!results[results.length - 1].meta.changes) throw new UserError("That bind was not found.");
  invalidateConfig(guildId);
}

export async function deleteBind(env, guildId, id) {
  const res = await exec(env.DB, "DELETE FROM binds WHERE id = ? AND guild_id = ?", id, guildId);
  if (!res.meta.changes) throw new UserError("That bind was not found.");
  invalidateConfig(guildId);
}

// `ids` is the full desired order. Only rows whose priority actually changes are written.
export async function reorderBinds(env, guildId, ids) {
  if (!Array.isArray(ids) || ids.length > MAX_BINDS || new Set(ids).size !== ids.length || !ids.every(Number.isInteger)) {
    throw new UserError("Invalid order.");
  }
  const current = await listBinds(env, guildId);
  if (current.length !== ids.length || !current.every(b => ids.includes(b.id))) throw new UserError("The bind list changed. Refresh and try again.");
  const ts = now();
  const changes = [];
  ids.forEach((id, index) => {
    if (current.find(b => b.id === id).priority !== index + 1) {
      changes.push(env.DB.prepare("UPDATE binds SET priority = ?, updated_at = ? WHERE id = ? AND guild_id = ?").bind(index + 1, ts, id, guildId));
    }
  });
  if (changes.length) await batch(env.DB, changes);
  invalidateConfig(guildId);
}

export async function saveSettings(env, guildId, body) {
  if (!body || typeof body !== "object") throw new UserError("Invalid request.");
  const bindMode = body.bindMode === "highest" ? "highest" : body.bindMode === "all" ? "all" : null;
  if (!bindMode) throw new UserError("Priority mode must be 'all' or 'highest'.");
  const cooldown = intIn(body.syncCooldown, 30, 3600, "Sync cooldown");
  let verified = null;
  if (body.verifiedRoleId) {
    verified = String(body.verifiedRoleId);
    if (!isSnowflake(verified)) throw new UserError("Invalid verified role.");
    const rc = await getRoleContext(env, guildId);
    const problem = roleProblem(rc, guildId, verified);
    if (problem) throw new UserError(`Verified role: ${problem}.`);
  }
  let bypass = null;
  if (body.bypassRoleId) {
    bypass = String(body.bypassRoleId);
    if (!isSnowflake(bypass)) throw new UserError("Invalid bypass role.");
    const rc = await getRoleContext(env, guildId);
    if (bypass === guildId || !rc.byId.has(bypass)) throw new UserError("Bypass role: choose an existing role other than @everyone.");
  }
  await exec(env.DB, `INSERT INTO guild_settings (guild_id, bind_mode, verified_role_id, bypass_role_id, sync_cooldown, updated_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(guild_id) DO UPDATE SET bind_mode = excluded.bind_mode, verified_role_id = excluded.verified_role_id, bypass_role_id = excluded.bypass_role_id,
      sync_cooldown = excluded.sync_cooldown, updated_at = excluded.updated_at`, guildId, bindMode, verified, bypass, cooldown, now());
  invalidateConfig(guildId);
  return { bindMode, verifiedRoleId: verified, bypassRoleId: bypass, syncCooldown: cooldown };
}

export async function getSettings(env, guildId) {
  return toSettings(await first(env.DB, "SELECT * FROM guild_settings WHERE guild_id = ?", guildId));
}
