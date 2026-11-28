import { first, all, exec, batch, DbError } from "./db.js";
import { UserError } from "./util.js";
import { lookupUsername, getUser } from "./roblox.js";

export const MAX_ACCOUNTS = 10;
export const CODE_TTL_SECONDS = 15 * 60;
export const ALREADY_LINKED = "That Roblox account is already linked to a different Discord account. Unlink it there first.";
const now = () => Math.floor(Date.now() / 1000);

export const accountsStmt = (db, userId, guildId) => db.prepare(`
  SELECT la.roblox_user_id AS id, la.roblox_username AS username, la.verified_at, aa.roblox_user_id AS active_id
  FROM linked_accounts la
  LEFT JOIN active_accounts aa ON aa.discord_user_id = la.discord_user_id AND aa.guild_id = ?
  WHERE la.discord_user_id = ? ORDER BY la.verified_at, la.roblox_user_id`).bind(guildId ?? "", userId);

// Picks the account used in a server: the explicit selection, else the only account.
export function pickActive(rows) {
  const chosen = rows.find(r => r.active_id && r.id === r.active_id);
  if (chosen) return { active: chosen, ambiguous: false };
  if (rows.length === 1) return { active: rows[0], ambiguous: false };
  return { active: null, ambiguous: rows.length > 1 };
}

export async function listAccounts(env, userId, guildId) {
  const [acc, pending] = await batch(env.DB, [
    accountsStmt(env.DB, userId, guildId),
    env.DB.prepare("SELECT roblox_username, code, expires_at FROM verification_codes WHERE discord_user_id = ? AND expires_at > ?").bind(userId, now())
  ]);
  const rows = acc.results || [];
  return { rows, ...pickActive(rows), pending: pending.results?.[0] || null };
}

export async function startVerification(env, userId, username) {
  const user = await lookupUsername(username);
  const [owner, count, pending] = await batch(env.DB, [
    env.DB.prepare("SELECT discord_user_id FROM linked_accounts WHERE roblox_user_id = ?").bind(user.id),
    env.DB.prepare("SELECT COUNT(*) AS n FROM linked_accounts WHERE discord_user_id = ?").bind(userId),
    env.DB.prepare("SELECT expires_at FROM verification_codes WHERE discord_user_id = ?").bind(userId)
  ]);
  const o = owner.results?.[0];
  if (o) throw new UserError(o.discord_user_id === userId ? `@${user.name} is already linked to your account.` : ALREADY_LINKED);
  if ((count.results?.[0]?.n ?? 0) >= MAX_ACCOUNTS) throw new UserError(`You can link up to ${MAX_ACCOUNTS} Roblox accounts. Remove one first.`);
  const p = pending.results?.[0];
  if (p && Number(p.expires_at) - CODE_TTL_SECONDS > now() - 10) throw new UserError("Please wait a few seconds before starting another verification.");
  const code = `ROVERIFY-${[...crypto.getRandomValues(new Uint8Array(4))].map(b => b.toString(16).padStart(2, "0")).join("").toUpperCase()}`;
  const expiresAt = now() + CODE_TTL_SECONDS;
  await batch(env.DB, [
    env.DB.prepare("DELETE FROM verification_codes WHERE expires_at <= ?").bind(now()),
    env.DB.prepare(`INSERT INTO verification_codes (discord_user_id, roblox_user_id, roblox_username, code, expires_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(discord_user_id) DO UPDATE SET roblox_user_id = excluded.roblox_user_id, roblox_username = excluded.roblox_username,
        code = excluded.code, expires_at = excluded.expires_at`).bind(userId, user.id, user.name, code, expiresAt)
  ]);
  return { username: user.name, code, expiresAt };
}

export async function confirmVerification(env, userId) {
  const pending = await first(env.DB, "SELECT * FROM verification_codes WHERE discord_user_id = ?", userId);
  if (!pending) throw new UserError("No active verification request. Start a new one first.");
  if (Number(pending.expires_at) <= now()) {
    await exec(env.DB, "DELETE FROM verification_codes WHERE discord_user_id = ?", userId);
    throw new UserError("Your verification code expired. Start again.");
  }
  const profile = await getUser(pending.roblox_user_id); // fresh read, never cached
  if (!profile.description.includes(pending.code)) {
    throw new UserError(`I couldn't find your verification code in the profile description of @${pending.roblox_username}. Add it, save your profile, then confirm again.`);
  }
  try {
    // UNIQUE(roblox_user_id) is the race-proof guard against two Discord users claiming one account.
    await batch(env.DB, [
      env.DB.prepare(`INSERT INTO linked_accounts (discord_user_id, roblox_user_id, roblox_username, verified_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(discord_user_id, roblox_user_id) DO UPDATE SET roblox_username = excluded.roblox_username, verified_at = excluded.verified_at`)
        .bind(userId, profile.id, profile.name, now()),
      env.DB.prepare("DELETE FROM verification_codes WHERE discord_user_id = ?").bind(userId)
    ]);
  } catch (error) {
    if (error instanceof DbError && error.unique) throw new UserError(ALREADY_LINKED);
    throw error;
  }
  return { id: profile.id, name: profile.name };
}

export async function removeAccount(env, userId, robloxId) {
  const [, , , res] = await batch(env.DB, [
    env.DB.prepare("DELETE FROM active_accounts WHERE discord_user_id = ? AND roblox_user_id = ?").bind(userId, robloxId),
    env.DB.prepare("DELETE FROM guild_members WHERE discord_user_id = ? AND roblox_user_id = ?").bind(userId, robloxId),
    env.DB.prepare("DELETE FROM verification_codes WHERE discord_user_id = ? AND roblox_user_id = ?").bind(userId, robloxId),
    env.DB.prepare("DELETE FROM linked_accounts WHERE discord_user_id = ? AND roblox_user_id = ?").bind(userId, robloxId)
  ]);
  if (!res.meta.changes) throw new UserError("That Roblox account is not linked to you.");
}

// Selection is stored per server. Skips the write when nothing changes.
export async function setActiveAccount(env, userId, guildId, robloxId) {
  const { rows, active } = await listAccounts(env, userId, guildId);
  const target = rows.find(r => r.id === robloxId);
  if (!target) throw new UserError("That Roblox account is not linked to you.");
  const changed = !(active && active.id === robloxId && target.active_id === robloxId);
  if (changed) {
    await exec(env.DB, `INSERT INTO active_accounts (discord_user_id, guild_id, roblox_user_id, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(discord_user_id, guild_id) DO UPDATE SET roblox_user_id = excluded.roblox_user_id, updated_at = excluded.updated_at`,
      userId, guildId, robloxId, now());
  }
  return { target, changed };
}
