import { UserError } from "./util.js";
import { memo } from "./cache.js";

const API = "https://discord.com/api/v10";
const MANAGE_ROLES = 0x10000000n;
const ADMINISTRATOR = 0x8n;
const MANAGE_NICKNAMES = 0x8000000n;

export async function discordApi(env, path, init = {}) {
  let response;
  try {
    response = await fetch(API + path, {
      ...init,
      headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "Content-Type": "application/json", ...init.headers },
      signal: AbortSignal.timeout(8000)
    });
  } catch (error) {
    throw new UserError(error?.name === "TimeoutError" ? "Discord took too long to respond. Please try again." : "Could not reach Discord. Please try again shortly.");
  }
  if (response.status === 204) return null;
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    console.error(`[discord] ${init.method || "GET"} ${path} -> HTTP ${response.status} code ${data?.code ?? "?"}`);
    const status = response.status;
    const error = new UserError(
      status === 429 ? "Discord is rate-limiting me. Please try again shortly."
      : status === 403 ? "Discord denied that action. Check my permissions and role position."
      : status === 404 ? "Discord could not find that member or role."
      : `Discord returned an error (HTTP ${status}).`);
    error.status = status;
    error.discordCode = data?.code ?? null; // e.g. 30005 = maximum number of roles reached
    error.retryAfter = Number(data?.retry_after) || 0; // seconds, set on HTTP 429
    throw error;
  }
  return data;
}

export async function editOriginalResponse(interaction, env, content) {
  try {
    const response = await fetch(`${API}/webhooks/${env.DISCORD_APPLICATION_ID}/${interaction.token}/messages/@original`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...(typeof content === "object" ? content : { content: String(content).slice(0, 1900) }), allowed_mentions: { parse: [] } }),
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) console.error("[discord] Could not edit deferred response: HTTP", response.status);
  } catch (error) {
    console.error("[discord] Could not edit deferred response:", error?.message);
  }
}

// Bot's own standing in the server, from REST (there is no Gateway cache in a Worker).
export const getRoleContext = (env, guildId) => memo(`dc:rc:${guildId}`, 45_000, () => fetchRoleContext(env, guildId));
async function fetchRoleContext(env, guildId) {
  let roles, me, guild;
  try {
    [roles, me, guild] = await Promise.all([
      discordApi(env, `/guilds/${guildId}/roles`),
      discordApi(env, `/guilds/${guildId}/members/${env.DISCORD_APPLICATION_ID}`), // a bot's user ID equals its application ID
      discordApi(env, `/guilds/${guildId}`)
    ]);
  } catch (error) {
    if (error.status === 404 || error.status === 403) {
      throw new UserError("I'm not in this server as a bot. Re-invite me with the `bot` and `applications.commands` scopes.");
    }
    throw error;
  }
  if (!Array.isArray(roles) || !Array.isArray(me?.roles) || !guild?.owner_id) throw new UserError("Discord returned an unexpected response. Please try again.");
  const byId = new Map(roles.map(role => [role.id, role]));
  const mine = [guildId, ...me.roles].map(id => byId.get(id)).filter(Boolean);
  const permissions = mine.reduce((acc, role) => acc | BigInt(role.permissions || "0"), 0n);
  return {
    byId, ownerId: guild.owner_id, botRoleIds: new Set(me.roles),
    botTop: Math.max(0, ...mine.map(role => role.position)),
    canManageRoles: (permissions & (MANAGE_ROLES | ADMINISTRATOR)) !== 0n,
    canManageNicknames: (permissions & (MANAGE_NICKNAMES | ADMINISTRATOR)) !== 0n
  };
}

export function roleProblem(rc, guildId, roleId) {
  const role = rc.byId.get(roleId);
  if (!role) return "that Discord role no longer exists";
  if (role.id === guildId) return "the @everyone role cannot be assigned";
  if (role.managed) return "integration/bot-managed roles cannot be assigned";
  if (!rc.canManageRoles) return "I don't have the Manage Roles permission";
  if (role.position >= rc.botTop) return "it is at or above my highest role (move my role higher)";
  return null;
}

export function memberProblem(rc, member) {
  if (member.user?.id === rc.ownerId) return "I can't change the server owner's roles.";
  const top = Math.max(0, ...(member.roles || []).map(id => rc.byId.get(id)?.position ?? 0));
  if (top >= rc.botTop) return "I can't change this member's roles: their highest role is at or above mine.";
  return null;
}

const MANAGE_GUILD = 0x20n;

// null when the user is not in the server.
export async function getMember(env, guildId, userId) {
  try { return await discordApi(env, `/guilds/${guildId}/members/${userId}`); }
  catch (error) { if (error.status === 404) return null; throw error; }
}

// Live, server-side permission check (never trusts the login-time snapshot). Cached 60s.
export const getManageAccess = (env, guildId, userId) => memo(`dc:acc:${guildId}:${userId}`, 60_000, async () => {
  const [rc, member] = await Promise.all([getRoleContext(env, guildId), getMember(env, guildId, userId)]);
  if (!member) return { member: false, manage: false };
  if (rc.ownerId === userId) return { member: true, manage: true };
  let perms = BigInt(rc.byId.get(guildId)?.permissions || "0");
  for (const id of member.roles || []) perms |= BigInt(rc.byId.get(id)?.permissions || "0");
  return { member: true, manage: (perms & (ADMINISTRATOR | MANAGE_GUILD)) !== 0n };
});

// IDs of servers the bot is in (REST; no Gateway). Cached 60s.
export const getBotGuildIds = env => memo("dc:botguilds", 60_000, async () => {
  const ids = new Set();
  let after = "";
  for (let page = 0; page < 5; page++) {
    const list = await discordApi(env, `/users/@me/guilds?limit=200${after ? `&after=${after}` : ""}`);
    if (!Array.isArray(list)) break;
    list.forEach(g => ids.add(g.id));
    if (list.length < 200) break;
    after = list[list.length - 1].id;
  }
  return ids;
});
