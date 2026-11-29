import { all } from "./db.js";
import { listBinds } from "./binds.js";
import { makeEmbed } from "./embeds.js";

const INLINE_MAX = 3; // up to this many groups are shown inline; more use the dropdown
const FOOTER = "Custombinds and priorities are managed on the dashboard.";
const roles = ids => ids.map(id => `<@&${id}>`).join(" ");
const cut = (text, max) => (text.length > max ? text.slice(0, max - 1) + "…" : text);

export async function loadGroups(env, guildId) {
  const groups = await all(env.DB, "SELECT * FROM guild_groups WHERE guild_id = ? ORDER BY group_name", guildId);
  const binds = await listBinds(env, guildId);
  return groups.map(g => {
    const lines = [
      ...binds.filter(b => b.type === "group" && b.groupId === g.group_id).map(b => `• Any member → ${roles(b.discordRoleIds)}`),
      ...binds.filter(b => b.type === "rank" && b.groupId === g.group_id).map(b => `• **${b.roleName}** (role ID ${b.robloxRoleId}) → ${roles(b.discordRoleIds)}`)
    ];
    return { id: String(g.group_id), name: g.group_name, lines };
  });
}

const picker = (groups, selectedId) => ({ type: 1, components: [{
  type: 3, custom_id: "grp:pick", placeholder: "Choose a group to see its binds",
  options: groups.slice(0, 25).map(g => ({ label: cut(g.name, 100), value: g.id, description: `ID ${g.id} · ${g.lines.length} bind${g.lines.length === 1 ? "" : "s"}`, default: g.id === selectedId }))
}] });

export function overviewPayload(base, groups) {
  const shown = groups.slice(0, 25);
  const list = shown.map(g => `• **${g.name}** · ${g.lines.length} bind${g.lines.length === 1 ? "" : "s"}`).join("\n");
  const more = groups.length > shown.length ? `\n…and ${groups.length - shown.length} more on the dashboard.` : "";
  return { ...makeEmbed(base, { title: "📋 Configured groups", description: `${groups.length} groups configured. Choose one from the menu below to see its binds.\n\n${cut(list, 3200)}${more}`, footer: FOOTER }),
    components: [picker(groups, null)] };
}

export function detailPayload(base, groups, group) {
  const body = [];
  let size = 0;
  for (const line of group.lines) { if (size + line.length > 3500) break; body.push(line); size += line.length + 1; }
  const hidden = group.lines.length - body.length;
  return { ...makeEmbed(base, { title: `📋 ${group.name}`, url: `https://www.roblox.com/groups/${group.id}`,
    description: (body.join("\n") || "*No binds yet.*") + (hidden > 0 ? `\n…and ${hidden} more on the dashboard.` : ""),
    fields: [{ name: "Group ID", value: `\`${group.id}\``, inline: true }, { name: "Binds", value: String(group.lines.length), inline: true }], footer: FOOTER }),
    components: [picker(groups, group.id), { type: 1, components: [{ type: 2, style: 2, label: "Back to list", custom_id: "grp:back" }] }] };
}

// What /group list shows: everything inline for small lists, a dropdown for longer ones.
export async function groupListPayload(env, guildId, base) {
  const groups = await loadGroups(env, guildId);
  if (!groups.length) return makeEmbed(base, { title: "No groups configured", description: "Add a Roblox group with **/group add**, then connect it to a Discord role with **/group bind** or **/group map**." });
  if (groups.length > INLINE_MAX) return overviewPayload(base, groups);
  return makeEmbed(base, { title: "📋 Configured groups", description: `${groups.length} group${groups.length === 1 ? "" : "s"} configured for this server.`,
    fields: groups.map(g => ({ name: `${g.name} · ${g.id}`, value: g.lines.join("\n") || "*No binds yet.*" })), footer: FOOTER });
}
