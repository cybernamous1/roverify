import { UserError } from "./util.js";
import { memo } from "./cache.js";

const USERS = "https://users.roblox.com";
const GROUPS = "https://groups.roblox.com";
const INVENTORY = "https://inventory.roblox.com";
const TIMEOUT_MS = 10000;
const USER_AGENT = "RoVerify/1.0 (Discord Roblox utility bot)";
const RECORD_NOT_FOUND = "Roblox record was not found.";
const UNEXPECTED = "Roblox returned an unexpected response. Please try again later.";

// ---- Input validation -------------------------------------------------------

export function parseRobloxId(value, label = "ID") {
  const text = String(value ?? "").trim();
  if (!/^[1-9]\d{0,14}$/.test(text)) throw new UserError(`${label} must be a positive whole number.`);
  return Number(text);
}

// Roblox-generated placeholder usernames (assigned when a username is reset): roblox_user_<USERID>.
// They are 21+ characters, so they exceed the 20-character limit that applies to chosen usernames; input is
// therefore accepted up to 32 characters and Roblox decides whether the name exists.
const GENERATED_USERNAME = /^roblox_user_([1-9]\d{0,14})$/i;

export function parseUsername(value) {
  const name = String(value ?? "").trim();
  if (!/^[A-Za-z0-9_]{3,32}$/.test(name)) {
    throw new UserError("That does not look like a valid Roblox username (3–32 letters, numbers or underscores).");
  }
  return name;
}

// ---- HTTP -------------------------------------------------------------------

// Returns { status, ok, data }. Network failures, timeouts and rate limits
// become user-facing errors; other statuses are left for the caller to judge.
async function request(url, init = {}) {
  let response;
  try {
    response = await fetch(url, {
      ...init,
      headers: { "user-agent": USER_AGENT, ...init.headers },
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
  } catch (error) {
    const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
    throw new UserError(timedOut
      ? "Roblox took too long to respond. Please try again shortly."
      : "Could not reach Roblox. Please try again shortly.");
  }
  if (response.status === 429) throw new UserError("Roblox is rate-limiting requests. Please try again shortly.");
  const data = await response.json().catch(() => null);
  return { status: response.status, ok: response.ok, data };
}

function expectJson({ status, ok, data }) {
  if (status === 404) throw new UserError(RECORD_NOT_FOUND);
  if (!ok) throw new UserError(`Roblox is unavailable right now (HTTP ${status}). Please try again later.`);
  if (data === null || typeof data !== "object") throw new UserError(UNEXPECTED);
  return data;
}

const isId = value => Number.isSafeInteger(value) && value > 0;

// ---- Public Roblox lookups --------------------------------------------------

export const lookupUsername = username => {
  const name = parseUsername(username);
  return memo(`rb:name:${name.toLowerCase()}`, 300_000, () => fetchUsername(name));
};
async function fetchUsername(name) {
  // A generated name contains the account's User ID, so resolve it by ID (the authoritative identifier) and
  // confirm that the account still carries exactly this username.
  const generated = GENERATED_USERNAME.exec(name);
  if (generated) {
    const user = await getUser(Number(generated[1])).catch(error => {
      if (error?.message === RECORD_NOT_FOUND) return null;
      throw error;
    });
    if (user && user.name.toLowerCase() === name.toLowerCase()) return { id: user.id, name: user.name, displayName: user.displayName };
  }
  const data = expectJson(await request(`${USERS}/v1/usernames/users`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ usernames: [name], excludeBannedUsers: false })
  }));
  if (!Array.isArray(data.data)) throw new UserError(UNEXPECTED);
  const user = data.data[0];
  if (!user) throw new UserError(`No Roblox account found for "${name}".`);
  if (!isId(user.id) || typeof user.name !== "string") throw new UserError(UNEXPECTED);
  return { id: user.id, name: user.name, displayName: user.displayName };
}

export async function getUser(userId) {
  const data = expectJson(await request(`${USERS}/v1/users/${parseRobloxId(userId, "User ID")}`));
  if (!isId(data.id) || typeof data.name !== "string") throw new UserError(UNEXPECTED);
  return {
    id: data.id,
    name: data.name,
    displayName: typeof data.displayName === "string" ? data.displayName : data.name,
    description: typeof data.description === "string" ? data.description : "",
    isBanned: data.isBanned === true
  };
}

export const getGroup = groupId => memo(`rb:group:${parseRobloxId(groupId, "Group ID")}`, 600_000, () => fetchGroup(groupId));
async function fetchGroup(groupId) {
  const data = expectJson(await request(`${GROUPS}/v1/groups/${parseRobloxId(groupId, "Group ID")}`));
  if (!isId(data.id) || typeof data.name !== "string") throw new UserError(UNEXPECTED);
  return { id: data.id, name: data.name };
}

// Roles of a group. `id` is the role ID used for matching; `rank` (0-255), `name` and
// `memberCount` are informational only.
export const getGroupRoles = groupId => memo(`rb:roles:${parseRobloxId(groupId, "Group ID")}`, 600_000, () => fetchGroupRoles(groupId));
async function fetchGroupRoles(groupId) {
  const data = expectJson(await request(`${GROUPS}/v1/groups/${parseRobloxId(groupId, "Group ID")}/roles`));
  if (!Array.isArray(data.roles)) throw new UserError(UNEXPECTED);
  return data.roles
    .filter(role => isId(role?.id) && typeof role.name === "string")
    .map(role => ({ id: role.id, name: role.name, rank: Number(role.rank), memberCount: Number(role.memberCount) || 0 }));
}

// Every group the user belongs to, with their role in each. One request covers
// all configured groups. A malformed body throws instead of looking like
// "not a member" (which would strip mapped Discord roles).
export const getUserGroups = userId => memo(`rb:ug:${parseRobloxId(userId, "User ID")}`, 45_000, () => fetchUserGroups(userId));
async function fetchUserGroups(userId) {
  const data = expectJson(await request(`${GROUPS}/v2/users/${parseRobloxId(userId, "User ID")}/groups/roles`));
  if (!Array.isArray(data.data)) throw new UserError(UNEXPECTED);
  return data.data
    .filter(item => isId(item?.group?.id) && isId(item?.role?.id))
    .map(item => ({ groupId: item.group.id, roleId: item.role.id, roleName: item.role.name, rank: item.role.rank }));
}

// Best effort only. Roblox's public inventory endpoint is not equivalent to
// MarketplaceService:UserOwnsGamePassAsync() (which only runs in-experience).
// Anything other than a clear record yields an honest "unable to confirm".
export async function checkGamePassOwnership(userId, gamePassId) {
  const user = parseRobloxId(userId, "User ID");
  const pass = parseRobloxId(gamePassId, "Game Pass ID");
  const { status, ok, data } = await request(`${INVENTORY}/v1/users/${user}/items/GamePass/${pass}`);
  if (!ok || !Array.isArray(data?.data)) {
    return {
      status: "unable",
      message: status === 401 || status === 403
        ? "Roblox did not allow this public inventory check, so ownership could not be confirmed."
        : "Roblox did not return a usable answer, so ownership could not be confirmed."
    };
  }
  if (data.data.some(item => Number(item?.id) === pass)) {
    return { status: "owned", message: "A public ownership record was found." };
  }
  return {
    status: "no_record",
    message: "No ownership record was returned. That may mean the user does not own it, or that Roblox does not expose it publicly — ownership could not be confirmed."
  };
}

// Avatar headshots for the dashboard. Purely cosmetic: failures return {}.
export function getHeadshots(ids) {
  const list = [...new Set(ids.filter(isId))].sort((a, b) => a - b).slice(0, 20);
  if (!list.length) return Promise.resolve({});
  return memo(`rb:shots:${list.join(",")}`, 600_000, async () => {
    try {
      const { ok, data } = await request(`https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${list.join(",")}&size=150x150&format=Png`);
      if (!ok || !Array.isArray(data?.data)) return {};
      return Object.fromEntries(data.data.filter(x => x?.state === "Completed" && typeof x.imageUrl === "string").map(x => [x.targetId, x.imageUrl]));
    } catch { return {}; }
  });
}
