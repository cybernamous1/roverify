import { batch } from "./db.js";
import { UserError, HttpError, code } from "./util.js";
import { getUserGroups } from "./roblox.js";
import { discordApi, getRoleContext, roleProblem, memberProblem, getMember } from "./discord.js";
import { accountsStmt, pickActive } from "./accounts.js";
import { getGuildConfig, bindMatches, bindLabel, renderNickname } from "./binds.js";

const now = () => Math.floor(Date.now() / 1000);
const FLOOR = { self: null, admin: 10, switch: 5, bulk: 0 }; // minimum seconds between syncs of one member

// Pure planning step. Only roles referenced by a bind (or the verified role) are "managed";
// everything else on the member is never touched. Roblox matching uses role IDs, never rank alone.
export function planSync({ binds, settings }, memberships) {
  const managed = new Set();
  const wanted = new Set();
  const report = [];
  if (settings.verifiedRoleId) { managed.add(settings.verifiedRoleId); wanted.add(settings.verifiedRoleId); }
  const matched = [];
  for (const bind of binds) {
    bind.discordRoleIds.forEach(id => managed.add(id));
    if (bindMatches(bind, memberships)) matched.push(bind);
  }
  // binds arrive sorted by priority; "highest" mode keeps only the first match.
  const applied = settings.bindMode === "highest" ? matched.slice(0, 1) : matched;
  for (const bind of applied) { bind.discordRoleIds.forEach(id => wanted.add(id)); report.push(`Matched ${bindLabel(bind)}`); }
  if (!applied.length) report.push("No binds matched this Roblox account.");
  if (settings.bindMode === "highest" && matched.length > 1) report.push(`${matched.length - 1} lower-priority match(es) ignored (priority mode).`);
  // The highest-priority applied bind that defines a nickname template decides the nickname.
  return { wanted, managed, report, nicknameTemplate: applied.find(b => b.nickname)?.nickname ?? null };
}

// kind: self | admin | switch | bulk. dryRun previews without changing anything.
export async function syncMember(env, guildId, targetId, { kind = "self", dryRun = false } = {}) {
  const [acc, gm] = await batch(env.DB, [
    accountsStmt(env.DB, targetId, guildId),
    env.DB.prepare("SELECT last_sync_at FROM guild_members WHERE guild_id = ? AND discord_user_id = ?").bind(guildId, targetId)
  ]);
  const rows = acc.results || [];
  const { active, ambiguous } = pickActive(rows);
  const who = kind === "self" || kind === "switch" ? "You have" : "That member has";
  if (!rows.length) throw new UserError(kind === "self" || kind === "switch" ? "You have not linked a Roblox account yet. Verify one first." : "That member has not linked a Roblox account.");
  if (ambiguous) throw new UserError(`${who} several linked accounts and none is selected for this server. Choose one in the dashboard (Connections).`);

  const config = await getGuildConfig(env, guildId);
  if (!config.binds.length && !config.settings.verifiedRoleId) throw new UserError("No binds are configured for this server yet. A server manager can add them in the dashboard.");

  if (!dryRun) {
    const floor = FLOOR[kind];
    const cooldown = floor === null ? config.settings.syncCooldown : Math.min(floor, config.settings.syncCooldown);
    const last = Number(gm.results?.[0]?.last_sync_at || 0);
    const wait = last + cooldown - now();
    if (wait > 0) { const e = new HttpError(`Please wait ${wait}s before synchronizing again.`, 429); e.retryAfter = wait; throw e; }
  }

  const member = await getMember(env, guildId, targetId);
  if (!member) throw new UserError("That user is not in this server.");
  const current = new Set(member.roles || []);
  // Members holding the bypass role are skipped entirely: no role changes and no nickname change.
  const bypassed = !!config.settings.bypassRoleId && current.has(config.settings.bypassRoleId);
  const plan = bypassed
    ? { wanted: new Set(), managed: new Set(), report: ["This member has the bypass role, so roles and nickname were left unchanged."], nicknameTemplate: null }
    : planSync(config, new Map((await getUserGroups(active.id)).map(m => [m.groupId, m]))); // throws on bad data: never strips roles
  const toAdd = [...plan.wanted].filter(id => !current.has(id));
  const toRemove = [...plan.managed].filter(id => !plan.wanted.has(id) && current.has(id));
  const accountName = member.user?.global_name || member.user?.username || "";
  const desiredNick = renderNickname(plan.nicknameTemplate, { roblox: active.username, name: accountName });
  const needNick = !!desiredNick && desiredNick !== (member.nick || "");

  const result = { account: { id: active.id, username: active.username }, report: plan.report, added: [], removed: [], problems: [], nickname: null, bypassed, dryRun, status: bypassed ? "bypass" : "ok" };
  const label = member.nick || accountName;

  if (toAdd.length || toRemove.length || needNick) {
    const rc = await getRoleContext(env, guildId);
    const nameOf = id => rc.byId.get(id)?.name ?? id;
    if (dryRun) {
      result.added = toAdd.map(nameOf); result.removed = toRemove.map(nameOf); if (needNick) result.nickname = desiredNick;
    } else {
      const blocked = memberProblem(rc, member);
      if (blocked) { result.problems.push(blocked); result.status = "blocked"; }
      else {
        const apply = async (ids, method) => {
          for (const id of ids) {
            const problem = roleProblem(rc, guildId, id);
            if (problem) { result.problems.push(`Can't ${method === "PUT" ? "add" : "remove"} ${nameOf(id)}: ${problem}.`); result.status = "partial"; continue; }
            try {
              await discordApi(env, `/guilds/${guildId}/members/${targetId}/roles/${id}`, { method, headers: { "X-Audit-Log-Reason": "RoVerify synchronization" } });
              (method === "PUT" ? result.added : result.removed).push(nameOf(id));
            } catch (error) {
              result.problems.push(`Couldn't ${method === "PUT" ? "add" : "remove"} ${nameOf(id)}: ${error.message}`);
              result.status = "partial";
              if (error.status === 429) throw error;
            }
          }
        };
        await apply(toAdd, "PUT");
        await apply(toRemove, "DELETE");
        if (needNick) {
          if (!rc.canManageNicknames) { result.problems.push("Can't change the nickname: I don't have the Manage Nicknames permission."); result.status = "partial"; }
          else {
            try {
              await discordApi(env, `/guilds/${guildId}/members/${targetId}`, { method: "PATCH", body: JSON.stringify({ nick: desiredNick }), headers: { "X-Audit-Log-Reason": "RoVerify synchronization" } });
              result.nickname = desiredNick;
            } catch (error) {
              result.problems.push(`Couldn't change the nickname: ${error.message}`);
              result.status = "partial";
              if (error.status === 429) throw error;
            }
          }
        }
      }
    }
  }

  if (!dryRun) {
    await env.DB.prepare(`INSERT INTO guild_members (guild_id, discord_user_id, roblox_user_id, roblox_username, discord_name, last_sync_at, last_status)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(guild_id, discord_user_id) DO UPDATE SET roblox_user_id = excluded.roblox_user_id, roblox_username = excluded.roblox_username,
        discord_name = excluded.discord_name, last_sync_at = excluded.last_sync_at, last_status = excluded.last_status`)
      .bind(guildId, targetId, active.id, active.username, label.slice(0, 80), now(), result.status).run().catch(error => console.error("[sync] member upsert", error?.message));
  }
  return result;
}

// Text for Discord slash replies.
export function formatReport(result) {
  const lines = [`Roblox account: ${code("@" + result.account.username)}`, ...result.report];
  for (const name of result.added) lines.push(`${result.dryRun ? "Would add" : "Added"} ${code(name)}.`);
  for (const name of result.removed) lines.push(`${result.dryRun ? "Would remove" : "Removed"} ${code(name)}.`);
  if (result.nickname) lines.push(`${result.dryRun ? "Would set" : "Set"} nickname to ${code(result.nickname)}.`);
  lines.push(...result.problems);
  if (!result.bypassed && !result.added.length && !result.removed.length && !result.nickname && !result.problems.length) lines.push("No role changes needed.");
  return lines;
}
