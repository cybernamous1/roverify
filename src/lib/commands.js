import { lookupUsername, getUser, getGroup, getGroupRoles, getUserGroups, checkGamePassOwnership, parseRobloxId, getHeadshots } from "./roblox.js";
import { discordApi, editOriginalResponse, getRoleContext, roleProblem } from "./discord.js";
import { first, all, exec, DbError } from "./db.js";
import { startVerification, confirmVerification, listAccounts, removeAccount } from "./accounts.js";
import { listBinds, createBind, updateBind, deleteBind, prepareBind, MAX_ROLES_PER_BIND } from "./binds.js";
import { UserError, userMessage, code, isSnowflake } from "./util.js";
import { syncMember } from "./sync.js";
import { makeEmbed, errorEmbed } from "./embeds.js";
import { groupListPayload, loadGroups, overviewPayload, detailPayload } from "./group-ui.js";
import { importGroupRanks, importEmbed } from "./group-import.js";
import { PANEL_PREFIX, parsePanelFields, panelPayload, isPanelMessage, fieldsFromMessage, panelDefaults, panelModal, usernameModal, modalValues, confirmRow, unlinkPrompt } from "./panel.js";

const EPHEMERAL = 64;
const WORK_DEADLINE_MS = 25000; // Workers cancel waitUntil work ~30s after the response
const message = text => ({ type: 4, data: { ...makeEmbed(null, { description: text, color: "error" }), flags: EPHEMERAL, allowed_mentions: { parse: [] } } });
const shotOf = async id => (await getHeadshots([id]))[id];
const list = names => names.map(n => code(n)).join(", ");
const defer = () => ({ type: 5, data: { flags: EPHEMERAL } });
const opt = (options, name) => options?.find(item => item.name === name)?.value;
const isManager = interaction => (BigInt(interaction.member?.permissions || "0") & 0x28n) !== 0n; // Manage Server or Administrator

function requireManager(interaction) {
  if (!interaction.guild_id) throw new UserError("This command can only be used in a server.");
  // Re-checked here because server admins can override default command permissions.
  if (!isManager(interaction)) throw new UserError("You need the **Manage Server** permission to do that.");
}

const SHOWN_GROUPS = 10;
// Informational only, never blocks linking: the account's membership in this server's registered groups (/group add).
// Any failure (Roblox down, bad data) becomes a note, because the account is already linked by the time this runs.
async function groupStatusField(env, guildId, robloxId) {
  try {
    const groups = await all(env.DB, "SELECT group_id, group_name FROM guild_groups WHERE guild_id = ? ORDER BY group_name", guildId);
    if (!groups.length) return null;
    const memberships = new Map((await getUserGroups(robloxId)).map(m => [m.groupId, m]));
    const lines = groups.slice(0, SHOWN_GROUPS).map(g => {
      const m = memberships.get(g.group_id);
      const rank = m && m.rank != null && Number.isFinite(Number(m.rank)) ? ` · Rank ${m.rank}` : "";
      return m ? `✅ **${g.group_name}**: ${m.roleName} (Role ID ${m.roleId}${rank})` : `❌ **${g.group_name}**: not a member`;
    });
    if (groups.length > SHOWN_GROUPS) lines.push(`…and ${groups.length - SHOWN_GROUPS} more`);
    return { name: "Group membership in this server", value: lines.join("\n") };
  } catch (error) {
    if (!(error instanceof UserError) || error instanceof DbError) console.error("[verify:groups]", error instanceof DbError ? error.detail : error);
    return { name: "Group membership in this server", value: "Couldn't check group membership right now. Your account is linked; run **/sync** to try again." };
  }
}

const handlers = {
  async account({ options, base }) {
    const found = await lookupUsername(opt(options, "username"));
    const profile = await getUser(found.id);
    return makeEmbed(base, {
      title: `${profile.displayName} (@${profile.name})`, url: `https://www.roblox.com/users/${profile.id}/profile`,
      description: profile.description.slice(0, 600) || "*No profile description.*",
      color: profile.isBanned ? "error" : "brand", thumbnail: await shotOf(profile.id),
      fields: [{ name: "Roblox ID", value: code(profile.id), inline: true }, { name: "Username", value: `@${profile.name}`, inline: true },
        { name: "Status", value: profile.isBanned ? "🚫 Banned" : "✅ Not banned", inline: true }]
    });
  },

  async verify({ options, userId, interaction, base }, env) {
    const sub = options?.[0];
    if (sub?.name === "start") {
      const v = await startVerification(env, userId, opt(sub.options, "username"));
      return makeEmbed(base, {
        title: "🔐 Verification started", color: "brand",
        description: `Add the code below to the description of **@${v.username}** on Roblox, save your profile, then run **/verify confirm**.`,
        fields: [{ name: "Your code", value: "```\n" + v.code + "\n```" }, { name: "Expires", value: `<t:${v.expiresAt}:R>`, inline: true }],
        footer: "Only your public profile description is checked. Never share your password or cookies."
      });
    }
    const linked = await confirmVerification(env, userId);
    return makeEmbed(base, {
      title: "✅ Account linked", color: "success", thumbnail: await shotOf(linked.id),
      description: `**@${linked.name}** is now linked to your Discord account.`,
      fields: [{ name: "Roblox ID", value: code(linked.id), inline: true },
        interaction.guild_id ? await groupStatusField(env, interaction.guild_id, linked.id) : null,
        { name: "Next step", value: "Run **/sync** in a server. Have several accounts? Choose the one each server uses on the dashboard." }]
    });
  },

  async unlink({ options, userId, base }, env) {
    const { rows } = await listAccounts(env, userId, null);
    if (!rows.length) throw new UserError("You don't have a linked Roblox account.");
    const name = opt(options, "username");
    let target = rows.length === 1 && !name ? rows[0] : rows.find(r => r.username.toLowerCase() === String(name ?? "").toLowerCase());
    if (!target) throw new UserError(rows.length > 1 ? "You have several linked accounts. Use `/unlink username:<name>` or manage them on the dashboard." : "That account is not linked to you.");
    await removeAccount(env, userId, target.id);
    return makeEmbed(base, { title: "🔓 Account unlinked", color: "success", description: `Your link to **@${target.username}** has been removed.`, footer: "Roles already granted stay until your next /sync." });
  },

  async group({ options, interaction, base }, env) {
    requireManager(interaction);
    const guildId = interaction.guild_id;
    const sub = options?.[0];
    if (sub?.name === "list") return await groupListPayload(env, guildId, base);
    const groupId = parseRobloxId(opt(sub?.options, "group_id"), "Group ID");
    if (sub?.name === "add") {
      const group = await getGroup(groupId);
      await exec(env.DB, `INSERT INTO guild_groups (guild_id, group_id, group_name) VALUES (?, ?, ?)
        ON CONFLICT(guild_id, group_id) DO UPDATE SET group_name=excluded.group_name`, guildId, group.id, group.name);
      return makeEmbed(base, { title: "➕ Group added", color: "success", description: `**${group.name}** is now configured for this server.`,
        fields: [{ name: "Group ID", value: code(group.id), inline: true }], footer: "RoVerify only reads group membership. It never changes Roblox ranks." });
    }
    if (sub?.name === "remove") {
      const configured = await first(env.DB, "SELECT group_name FROM guild_groups WHERE guild_id = ? AND group_id = ?", guildId, groupId);
      if (!configured) throw new UserError("That group is not configured for this server.");
      // Never deletes binds: a group that is still in use must be unbound first (/group unbind, or Delete on the dashboard).
      const used = (await listBinds(env, guildId)).filter(b => b.groupId === groupId || b.conditions?.some(c => c.group === groupId));
      if (used.length) throw new UserError(`${configured.group_name} still has ${used.length} bind${used.length === 1 ? "" : "s"}. Remove ${used.length === 1 ? "it" : "them"} first with /group unbind or on the dashboard, then run this again.`);
      await exec(env.DB, "DELETE FROM guild_groups WHERE guild_id = ? AND group_id = ?", guildId, groupId);
      return makeEmbed(base, { title: "➖ Group removed", color: "success", description: `**${configured.group_name}** is no longer configured for this server.`,
        footer: "Add it again any time with /group add." });
    }
    if (sub?.name === "import") {
      // Roles are created one by one, so this can take a while; the reply is already deferred and edited when it finishes.
      const result = await importGroupRanks(env, guildId, groupId, {
        includeGuest: opt(sub.options, "include_guest") === true, syncExisting: opt(sub.options, "sync_existing") === true
      }, { onProgress: progress => editOriginalResponse(interaction, env, importEmbed(base, progress)) });
      return importEmbed(base, result);
    }
    const discordRoleId = String(opt(sub?.options, "discord_role"));
    if (!isSnowflake(discordRoleId)) throw new UserError("Invalid Discord role.");
    const existingGroupBind = async () => (await listBinds(env, guildId)).find(b => b.type === "group" && b.groupId === groupId);
    if (sub?.name === "bind" || sub?.name === "unbind") {
      if (sub.name === "unbind") {
        // With roblox_role_id the target is that role's Rankbind; without it, the group's Groupbind (unchanged behaviour).
        const rawRank = opt(sub.options, "roblox_role_id");
        const rankId = rawRank == null ? null : parseRobloxId(rawRank, "Roblox role ID");
        const bind = rankId == null ? await existingGroupBind()
          : (await listBinds(env, guildId)).find(b => b.type === "rank" && b.groupId === groupId && b.robloxRoleId === rankId);
        if (!bind || !bind.discordRoleIds.includes(discordRoleId)) throw new UserError(rankId == null ? "That group bind does not exist." : "That rank bind does not exist.");
        const left = bind.discordRoleIds.filter(id => id !== discordRoleId);
        if (left.length) await updateBind(env, guildId, bind.id, { ...bind, groupName: bind.groupName, discordRoleIds: left, conditions: null, matchMode: "all", name: null });
        else await deleteBind(env, guildId, bind.id);
        return makeEmbed(base, { title: rankId == null ? "➖ Group bind removed" : "➖ Rank bind removed", color: "success",
          description: rankId == null ? `Members of this group will no longer receive <@&${discordRoleId}>.` : `Members with Roblox role ID ${code(rankId)} will no longer receive <@&${discordRoleId}>.`, footer: "Members keep the role until they are next synced." });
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
      return makeEmbed(base, { title: "🔗 Group bind saved", color: "success", description: `Every member of **${configured.group_name}** will receive <@&${discordRoleId}> when synced.` });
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
    return makeEmbed(base, { title: "🔗 Rank mapped", color: "success", description: `**${robloxRole.name}** in **${configured.group_name}** now gives <@&${discordRoleId}>.`,
      fields: [{ name: "Roblox role ID", value: code(robloxRole.id), inline: true }, { name: "Rank", value: code(robloxRole.rank), inline: true }] });
  },

  async sync({ options, userId, interaction, base }, env) {
    if (!interaction.guild_id) throw new UserError("This command can only be used in a server.");
    const targetId = String(opt(options, "member") ?? userId);
    if (!isSnowflake(targetId)) throw new UserError("Invalid member.");
    if (targetId !== userId) requireManager(interaction); // members may sync themselves only
    if (interaction.data.resolved?.users?.[targetId]?.bot) throw new UserError("Bots cannot link Roblox accounts.");
    const result = await syncMember(env, interaction.guild_id, targetId, { kind: targetId === userId ? "self" : "admin" });
    const changed = result.added.length || result.removed.length || result.nickname;
    const title = result.bypassed ? "⏭️ Sync skipped" : result.problems.length ? (changed ? "⚠️ Synced with issues" : "⚠️ Sync needs attention") : changed ? "✅ Roles synced" : "✔️ Already up to date";
    const color = result.problems.length ? (result.status === "blocked" ? "error" : "warn") : result.bypassed ? "brand" : "success";
    return makeEmbed(base, {
      title, color, thumbnail: await shotOf(result.account.id), description: result.report.map(line => `• ${line}`).join("\n"),
      fields: [{ name: "Roblox account", value: `@${result.account.username}`, inline: true },
        { name: "Added", value: list(result.added), inline: true }, { name: "Removed", value: list(result.removed), inline: true },
        { name: "Nickname", value: result.nickname ? code(result.nickname) : "", inline: true },
        { name: "⚠️ Needs attention", value: result.problems.map(p => `• ${p}`).join("\n") }]
    });
  },

  async gamepass({ options, base }, env) {
    const passId = parseRobloxId(opt(options, "gamepass_id"), "Game Pass ID");
    const user = await lookupUsername(opt(options, "username"));
    const result = await checkGamePassOwnership(user.id, passId);
    const look = { owned: ["✅ Ownership record found", "success"], no_record: ["❌ No record found", "brand"], unable: ["⚠️ Unable to confirm", "warn"] }[result.status] || ["Game Pass check", "brand"];
    return makeEmbed(base, { title: look[0], color: look[1], description: result.message, thumbnail: await shotOf(user.id),
      fields: [{ name: "Player", value: `@${user.name}`, inline: true }, { name: "Game Pass ID", value: code(passId), inline: true }],
      footer: "Best-effort public inventory check. Don't use it as a security gate." });
  }
};

async function runDeferred(interaction, env, work, base) {
  let timer;
  const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(new UserError("That took too long. Please try again.")), WORK_DEADLINE_MS); });
  let content;
  try {
    content = await Promise.race([work(), deadline]);
  } catch (error) {
    if (!(error instanceof UserError) || error instanceof DbError) console.error(`[command:${interaction.data?.name}]`, error instanceof DbError ? error.detail : error);
    content = errorEmbed(base, userMessage(error));
  } finally {
    clearTimeout(timer);
  }
  await editOriginalResponse(interaction, env, content);
}

// Dropdown / button clicks on the /group list message. Database-only, so it answers within Discord's 3 seconds.
async function handleComponent(interaction, env, base) {
  const respond = payload => ({ type: 7, data: { ...payload, allowed_mentions: { parse: [] } } });
  const fail = text => ({ type: 4, data: { ...errorEmbed(base, text), flags: EPHEMERAL, allowed_mentions: { parse: [] } } });
  try {
    requireManager(interaction);
    const groups = await loadGroups(env, interaction.guild_id);
    const id = interaction.data?.custom_id;
    if (id === "grp:back") return groups.length ? respond(overviewPayload(base, groups)) : fail("No groups are configured.");
    if (id === "grp:pick") {
      const group = groups.find(g => g.id === String(interaction.data.values?.[0]));
      return group ? respond(detailPayload(base, groups, group)) : fail("That group is no longer configured.");
    }
    return fail("Unknown action.");
  } catch (error) {
    if (!(error instanceof UserError) || error instanceof DbError) console.error("[component]", error instanceof DbError ? error.detail : error);
    return fail(userMessage(error));
  }
}

// ---- Verification panel (buttons + popups). Nothing is stored: the panel's settings live in the posted message. ----
const panelSafe = async fn => {
  try { return await fn(); } catch (error) {
    if (!(error instanceof UserError) || error instanceof DbError) console.error("[panel]", error instanceof DbError ? error.detail : error);
    return message(userMessage(error));
  }
};
const userOf = interaction => interaction.member?.user?.id || interaction.user?.id;

// /panel send channel:#x  -> opens the settings popup (immediate response; Discord's 3s limit rules out deferring).
const panelSendOpen = interaction => panelSafe(async () => {
  requireManager(interaction);
  const sub = interaction.data.options?.[0];
  const channelId = String(opt(sub?.options, "channel") ?? "");
  if (sub?.name !== "send" || !isSnowflake(channelId)) throw new UserError("Choose a channel to post the panel in.");
  return { type: 9, data: panelModal(`${PANEL_PREFIX}m:send:${channelId}`, "Verification panel", panelDefaults()) };
});

// Right-click a panel message -> Apps -> Edit panel: same popup, pre-filled from the message.
const panelEditOpen = (interaction, env) => panelSafe(async () => {
  requireManager(interaction);
  const target = interaction.data.resolved?.messages?.[interaction.data.target_id];
  if (!isPanelMessage(target, env.DISCORD_APPLICATION_ID)) throw new UserError("That isn't a RoVerify panel. Use this on a panel message I posted.");
  return { type: 9, data: panelModal(`${PANEL_PREFIX}m:edit:${target.channel_id ?? interaction.channel_id}:${target.id}`, "Edit panel", fieldsFromMessage(target)) };
});

// Popup submitted. Permission is re-checked here, and the channel must belong to this server.
async function publishPanel(interaction, env, base, kind, channelId, messageId, values) {
  requireManager(interaction);
  if (!isSnowflake(channelId) || (kind === "edit" && !isSnowflake(messageId))) throw new UserError("That panel target is invalid. Start again.");
  const body = JSON.stringify(panelPayload(base, parsePanelFields(values)));
  let sent;
  try {
    const channel = await discordApi(env, `/channels/${channelId}`);
    if (channel?.guild_id !== interaction.guild_id || ![0, 5].includes(channel?.type)) throw new UserError("That isn't a text channel in this server.");
    sent = kind === "send" ? await discordApi(env, `/channels/${channelId}/messages`, { method: "POST", body })
      : await discordApi(env, `/channels/${channelId}/messages/${messageId}`, { method: "PATCH", body });
  } catch (error) {
    if (error.status === 403) throw new UserError(kind === "send" ? "I can't post in that channel. I need View Channel, Send Messages and Embed Links there."
      : "I couldn't edit that message. I can only edit panels I posted, and I need access to the channel.");
    throw error;
  }
  return makeEmbed(base, { title: kind === "send" ? "✅ Panel posted" : "✅ Panel updated", color: "success",
    description: `[Jump to the panel](https://discord.com/channels/${interaction.guild_id}/${channelId}/${sent?.id ?? messageId})`,
    footer: "Right-click the panel, then Apps → Edit panel, to change it later." });
}

function handlePanelModal(interaction, env, ctx, base) {
  const [, , kind, a, b] = String(interaction.data?.custom_id || "").split(":");
  const values = modalValues(interaction), userId = userOf(interaction);
  if (kind === "verify") {
    ctx.waitUntil(runDeferred(interaction, env, async () => {
      const out = await handlers.verify({ options: [{ name: "start", options: [{ name: "username", value: String(values.username ?? "").trim() }] }], userId, interaction, base }, env);
      const embed = out.embeds[0];
      embed.description = embed.description.replace("run **/verify confirm**", "press **Confirm** below");
      return { ...out, components: confirmRow() };
    }, base));
    return defer();
  }
  if (kind === "send" || kind === "edit") {
    ctx.waitUntil(runDeferred(interaction, env, () => publishPanel(interaction, env, base, kind, a, b, values), base));
    return defer();
  }
  return message("Unsupported interaction.");
}

// Buttons on the panel message. Public: every action runs as the person who clicked, never as a manager.
const handlePanelComponent = (interaction, env, ctx, base) => panelSafe(async () => {
  const id = String(interaction.data?.custom_id || ""), userId = userOf(interaction);
  const update = payload => ({ type: 7, data: { ...payload, allowed_mentions: { parse: [] } } });
  const runAs = work => { ctx.waitUntil(runDeferred(interaction, env, () => work({ userId, interaction, base }), base)); return defer(); };
  if (id === `${PANEL_PREFIX}verify`) return { type: 9, data: usernameModal() };
  if (id === `${PANEL_PREFIX}confirm`) return runAs(a => handlers.verify({ ...a, options: [{ name: "confirm" }] }, env));
  if (id === `${PANEL_PREFIX}sync`) return runAs(a => handlers.sync({ ...a, options: [] }, env));
  if (id === `${PANEL_PREFIX}unlink`) {
    const { rows } = await listAccounts(env, userId, null);
    if (!rows.length) throw new UserError("You don't have a linked Roblox account.");
    return { type: 4, data: { ...unlinkPrompt(base, rows), flags: EPHEMERAL, allowed_mentions: { parse: [] } } };
  }
  if (id === `${PANEL_PREFIX}ulx`) return update({ ...makeEmbed(base, { title: "Cancelled", description: "Nothing was changed.", color: "brand" }), components: [] });
  if (id.startsWith(`${PANEL_PREFIX}ul:`)) {
    const robloxId = Number(id.slice(PANEL_PREFIX.length + 3));
    const target = Number.isSafeInteger(robloxId) ? (await listAccounts(env, userId, null)).rows.find(r => r.id === robloxId) : null;
    if (!target) throw new UserError("That account isn't linked to you.");
    await removeAccount(env, userId, target.id); // also scoped to this user in SQL
    return update({ ...makeEmbed(base, { title: "🔓 Account unlinked", color: "success", description: `Your link to **@${target.username}** has been removed.`,
      footer: "Roles already granted stay until your next /sync." }), components: [] });
  }
  throw new UserError("Unknown action.");
});

export function handleInteraction(interaction, env, ctx, base = "") {
  if (interaction.type === 3) return String(interaction.data?.custom_id || "").startsWith(PANEL_PREFIX) ? handlePanelComponent(interaction, env, ctx, base) : handleComponent(interaction, env, base);
  if (interaction.type === 5) return handlePanelModal(interaction, env, ctx, base);
  if (interaction.type !== 2) return message("Unsupported interaction.");
  if (interaction.data?.type === 3) return panelEditOpen(interaction, env); // message context-menu command
  if (interaction.data?.name === "panel") return panelSendOpen(interaction);
  const handler = handlers[interaction.data?.name];
  if (!handler) return message("Unknown RoVerify command.");
  const userId = interaction.member?.user?.id || interaction.user?.id;
  // Acknowledge now (Discord's ~3s limit); do the Roblox/D1/Discord work and edit the reply afterwards.
  ctx.waitUntil(runDeferred(interaction, env, () =>
    handler({ options: interaction.data.options, userId, interaction, base }, env), base));
  return defer();
}
