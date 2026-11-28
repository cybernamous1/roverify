import { lookupUsername, getUser, getHeadshots, getSocialCounts, getGroup, getGroupRoles, checkGamePassOwnership, parseRobloxId } from "./roblox.js";
import { discordApi, editOriginalResponse, getRoleContext, roleProblem } from "./discord.js";
import { first, all, exec, DbError } from "./db.js";
import { startVerification, confirmVerification, listAccounts, removeAccount } from "./accounts.js";
import { listBinds, createBind, updateBind, deleteBind, prepareBind, MAX_ROLES_PER_BIND } from "./binds.js";
import { UserError, userMessage, code, isSnowflake } from "./util.js";
import { syncMember, formatReport } from "./sync.js";

const EPHEMERAL = 64;
const WORK_DEADLINE_MS = 25000; // Workers cancel waitUntil work ~30s after the response
const message = content => ({ type: 4, data: { content, flags: EPHEMERAL, allowed_mentions: { parse: [] } } });
const defer = () => ({ type: 5, data: { flags: EPHEMERAL } });
const opt = (options, name) => options?.find(item => item.name === name)?.value;
const isManager = interaction => (BigInt(interaction.member?.permissions || "0") & 0x28n) !== 0n; // Manage Server or Administrator

function requireManager(interaction) {
  if (!interaction.guild_id) throw new UserError("This command can only be used in a server.");
  // Re-checked here because server admins can override default command permissions.
  if (!isManager(interaction)) throw new UserError("You need the **Manage Server** permission to do that.");
}

const handlers = {
  async account({ options }, env) {
    const found = await lookupUsername(opt(options, "username"));
    const [profile, shots, social, linked] = await Promise.all([
      getUser(found.id), getHeadshots([found.id]), getSocialCounts(found.id),
      first(env.DB, "SELECT 1 AS x FROM linked_accounts WHERE roblox_user_id = ?", found.id)
    ]);
    const created = profile.created ? Math.floor(Date.parse(profile.created) / 1000) : null;
    const num = n => (n === null ? "—" : n.toLocaleString("en-US"));
    const url = `https://www.roblox.com/users/${profile.id}/profile`;
    return {
      embeds: [{
        title: profile.displayName,
        url,
        description: profile.description.trim().slice(0, 350) || "*No profile description.*",
        color: profile.isBanned ? 0xE5484D : 0x1F6FEB,
        thumbnail: shots[profile.id] ? { url: shots[profile.id] } : undefined,
        fields: [
          { name: "Username", value: `@${profile.name}`, inline: true },
          { name: "User ID", value: code(profile.id), inline: true },
          { name: "Status", value: profile.isBanned ? "🚫 Banned" : "✅ Active", inline: true },
          { name: "Account created", value: created ? `<t:${created}:D>\n(<t:${created}:R>)` : "—", inline: true },
          { name: "Friends", value: num(social.friends), inline: true },
          { name: "Followers", value: num(social.followers), inline: true },
          { name: "RoVerify", value: linked ? "✅ Verified & linked" : "Not linked to a Discord account", inline: false }
        ],
        footer: { text: "RoVerify • Public Roblox data" }
      }],
      components: [{ type: 1, components: [{ type: 2, style: 5, label: "View on Roblox", url }] }]
    };
  },

  async verify({ options, userId }, env) {
    const sub = options?.[0];
    if (sub?.name === "start") {
      const v = await startVerification(env, userId, opt(sub.options, "username"));
      return `Verification started for **@${v.username}**.\nAdd this exact code to your Roblox profile description:\n\`${v.code}\`\nThen save your profile and run **/verify confirm** within 15 minutes.\n\nOnly the public profile description is checked. Never share your Roblox password or cookies.`;
    }
    const linked = await confirmVerification(env, userId);
    return `Successfully linked **@${linked.name}** (Roblox ID ${linked.id}) to your Discord account.\nHave several accounts? Pick the one to use in each server on the dashboard.`;
  },

  async unlink({ options, userId }, env) {
    const { rows } = await listAccounts(env, userId, null);
    if (!rows.length) throw new UserError("You don't have a linked Roblox account.");
    const name = opt(options, "username");
    let target = rows.length === 1 && !name ? rows[0] : rows.find(r => r.username.toLowerCase() === String(name ?? "").toLowerCase());
    if (!target) throw new UserError(rows.length > 1 ? "You have several linked accounts. Use `/unlink username:<name>` or manage them on the dashboard." : "That account is not linked to you.");
    await removeAccount(env, userId, target.id);
    return `Your link to **@${target.username}** has been removed. Roles already granted stay until your next /sync.`;
  },

  async group({ options, interaction }, env) {
    requireManager(interaction);
    const guildId = interaction.guild_id;
    const sub = options?.[0];
    if (sub?.name === "list") {
      const groups = await all(env.DB, "SELECT * FROM guild_groups WHERE guild_id = ? ORDER BY group_name", guildId);
      if (!groups.length) return "No groups configured.";
      const binds = await listBinds(env, guildId);
      const roles = ids => ids.map(id => `<@&${id}>`).join(" ");
      return groups.map(g => [`• ${code(g.group_name)} — ${g.group_id}`,
        ...binds.filter(b => b.type === "group" && b.groupId === g.group_id).map(b => `   ◦ any member → ${roles(b.discordRoleIds)}`),
        ...binds.filter(b => b.type === "rank" && b.groupId === g.group_id).map(b => `   ◦ ${code(b.roleName)} (role ID ${b.robloxRoleId}) → ${roles(b.discordRoleIds)}`)
      ].join("\n")).join("\n") + "\nCustombinds and priorities are managed on the dashboard.";
    }
    const groupId = parseRobloxId(opt(sub?.options, "group_id"), "Group ID");
    if (sub?.name === "add") {
      const group = await getGroup(groupId);
      await exec(env.DB, `INSERT INTO guild_groups (guild_id, group_id, group_name) VALUES (?, ?, ?)
        ON CONFLICT(guild_id, group_id) DO UPDATE SET group_name=excluded.group_name`, guildId, group.id, group.name);
      return `Added Roblox group ${code(group.name)} (ID ${group.id}). RoVerify only reads group membership; it never changes Roblox ranks.`;
    }
    const discordRoleId = String(opt(sub?.options, "discord_role"));
    if (!isSnowflake(discordRoleId)) throw new UserError("Invalid Discord role.");
    const existingGroupBind = async () => (await listBinds(env, guildId)).find(b => b.type === "group" && b.groupId === groupId);
    if (sub?.name === "bind" || sub?.name === "unbind") {
      if (sub.name === "unbind") {
        const bind = await existingGroupBind();
        if (!bind || !bind.discordRoleIds.includes(discordRoleId)) throw new UserError("That group bind does not exist.");
        const left = bind.discordRoleIds.filter(id => id !== discordRoleId);
        if (left.length) await updateBind(env, guildId, bind.id, { ...bind, groupName: bind.groupName, discordRoleIds: left, conditions: null, matchMode: "all", name: null });
        else await deleteBind(env, guildId, bind.id);
        return "Group bind removed. Members keep the role until they are next synced.";
      }
      const configured = await first(env.DB, "SELECT group_name FROM guild_groups WHERE guild_id = ? AND group_id = ?", guildId, groupId);
      if (!configured) throw new UserError("That group is not configured for this server. Add it first with /group add.");
      const rc = await getRoleContext(env, guildId);
      const problem = roleProblem(rc, guildId, discordRoleId);
      if (problem) throw new UserError(`I can't use that Discord role: ${problem}.`);
      const bind = await existingGroupBind();
      if (bind) {
        if (!bind.discordRoleIds.includes(discordRoleId)) {
          if (bind.discordRoleIds.length >= MAX_ROLES_PER_BIND) throw new UserError(`A bind can have at most ${MAX_ROLES_PER_BIND} roles.`);
          await updateBind(env, guildId, bind.id, { ...bind, discordRoleIds: [...bind.discordRoleIds, discordRoleId], conditions: null, matchMode: "all", name: null });
        }
      } else {
        await createBind(env, guildId, { type: "group", groupId, groupName: configured.group_name, robloxRoleId: null, roleName: null, roleRank: null,
          name: null, matchMode: "all", conditions: null, discordRoleIds: [discordRoleId] });
      }
      return `Group bind saved: every member of ${code(configured.group_name)} will receive ${code(rc.byId.get(discordRoleId).name)} when synced.`;
    }
    // map (Rankbind): replaces the Discord roles of that Roblox role's rankbind with this one role
    const roleId = parseRobloxId(opt(sub?.options, "roblox_role_id"), "Roblox role ID");
    const configured = await first(env.DB, "SELECT group_name FROM guild_groups WHERE guild_id = ? AND group_id = ?", guildId, groupId);
    if (!configured) throw new UserError("That group is not configured for this server. Add it first with /group add.");
    const roles = await getGroupRoles(groupId);
    const robloxRole = roles.find(r => r.id === roleId);
    if (!robloxRole) {
      const hint = roles.some(r => r.rank === roleId) ? " That number matches a *rank*; mapping needs the role **ID**." : "";
      throw new UserError(`That Roblox role ID was not found in group ${groupId}.${hint}`);
    }
    const prepared = await prepareBind(env, guildId, { type: "rank", groupId, robloxRoleId: roleId, discordRoleIds: [discordRoleId] });
    const existing = (await listBinds(env, guildId)).find(b => b.type === "rank" && b.groupId === groupId && b.robloxRoleId === roleId);
    if (existing) await updateBind(env, guildId, existing.id, prepared); else await createBind(env, guildId, prepared);
    const rc = await getRoleContext(env, guildId);
    return `Mapped Roblox role ${code(robloxRole.name)} (role ID ${robloxRole.id}, rank ${robloxRole.rank}) to Discord role ${code(rc.byId.get(discordRoleId).name)}.`;
  },

  async sync({ options, userId, interaction }, env) {
    if (!interaction.guild_id) throw new UserError("This command can only be used in a server.");
    const targetId = String(opt(options, "member") ?? userId);
    if (!isSnowflake(targetId)) throw new UserError("Invalid member.");
    if (targetId !== userId) requireManager(interaction); // members may sync themselves only
    if (interaction.data.resolved?.users?.[targetId]?.bot) throw new UserError("Bots cannot link Roblox accounts.");
    const result = await syncMember(env, interaction.guild_id, targetId, { kind: targetId === userId ? "self" : "admin" });
    return `**RoVerify sync report:**\n${formatReport(result).map(line => `• ${line}`).join("\n")}`;
  },

  async gamepass({ options }, env) {
    const passId = parseRobloxId(opt(options, "gamepass_id"), "Game Pass ID");
    const user = await lookupUsername(opt(options, "username"));
    const result = await checkGamePassOwnership(user.id, passId);
    const label = { owned: "Ownership record found", no_record: "No record found", unable: "Unable to confirm" }[result.status];
    return `**@${user.name}** — Game Pass **${passId}**: **${label}**\n${result.message}\n\nThis is a best-effort public inventory check, not the in-experience Roblox ownership check. Do not use it as a security gate.`;
  }
};

async function runDeferred(interaction, env, work) {
  let timer;
  const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(new UserError("That took too long. Please try again.")), WORK_DEADLINE_MS); });
  let content;
  try {
    content = await Promise.race([work(), deadline]);
  } catch (error) {
    if (!(error instanceof UserError) || error instanceof DbError) console.error(`[command:${interaction.data?.name}]`, error instanceof DbError ? error.detail : error);
    content = userMessage(error);
  } finally {
    clearTimeout(timer);
  }
  await editOriginalResponse(interaction, env, content);
}

export function handleInteraction(interaction, env, ctx) {
  if (interaction.type !== 2) return message("Unsupported interaction.");
  const handler = handlers[interaction.data?.name];
  if (!handler) return message("Unknown RoVerify command.");
  const userId = interaction.member?.user?.id || interaction.user?.id;
  // Acknowledge now (Discord's ~3s limit); do the Roblox/D1/Discord work and edit the reply afterwards.
  ctx.waitUntil(runDeferred(interaction, env, () =>
    handler({ options: interaction.data.options, userId, interaction }, env)));
  return defer();
}
