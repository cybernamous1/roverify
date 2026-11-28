-- RoVerify full schema (bot + dashboard). Safe to re-run (IF NOT EXISTS).
-- Fresh/old database: run delete.sql first, then this file.

-- Many Roblox accounts per Discord user; one Roblox account belongs to exactly one Discord user.
CREATE TABLE IF NOT EXISTS linked_accounts (
  discord_user_id TEXT NOT NULL,
  roblox_user_id INTEGER NOT NULL UNIQUE,
  roblox_username TEXT NOT NULL,
  verified_at INTEGER NOT NULL,
  PRIMARY KEY (discord_user_id, roblox_user_id)
) WITHOUT ROWID;

-- Which linked account a user uses in which server.
CREATE TABLE IF NOT EXISTS active_accounts (
  discord_user_id TEXT NOT NULL,
  guild_id TEXT NOT NULL,
  roblox_user_id INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (discord_user_id, guild_id),
  FOREIGN KEY (discord_user_id, roblox_user_id)
    REFERENCES linked_accounts (discord_user_id, roblox_user_id) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS verification_codes (
  discord_user_id TEXT PRIMARY KEY,
  roblox_user_id INTEGER NOT NULL,
  roblox_username TEXT NOT NULL,
  code TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS guild_groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id TEXT NOT NULL,
  group_id INTEGER NOT NULL,
  group_name TEXT NOT NULL,
  UNIQUE (guild_id, group_id)
);

-- Rankbinds, Groupbinds and Custombinds. discord_role_ids is a JSON array of role IDs.
-- Lower priority number = higher priority.
CREATE TABLE IF NOT EXISTS binds (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('rank','group','custom')),
  priority INTEGER NOT NULL,
  group_id INTEGER,
  group_name TEXT,
  roblox_role_id INTEGER,
  role_name TEXT,
  role_rank INTEGER,
  name TEXT,
  match_mode TEXT NOT NULL DEFAULT 'all' CHECK (match_mode IN ('all','any')),
  conditions TEXT,
  discord_role_ids TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_binds_guild ON binds (guild_id, priority);
CREATE UNIQUE INDEX IF NOT EXISTS uq_bind_rank ON binds (guild_id, group_id, roblox_role_id) WHERE type = 'rank';
CREATE UNIQUE INDEX IF NOT EXISTS uq_bind_group ON binds (guild_id, group_id) WHERE type = 'group';
CREATE UNIQUE INDEX IF NOT EXISTS uq_bind_custom ON binds (guild_id, name) WHERE type = 'custom';

-- No row = defaults (bind_mode all, cooldown 60s).
CREATE TABLE IF NOT EXISTS guild_settings (
  guild_id TEXT PRIMARY KEY,
  bind_mode TEXT NOT NULL DEFAULT 'all' CHECK (bind_mode IN ('all','highest')),
  verified_role_id TEXT,
  sync_cooldown INTEGER NOT NULL DEFAULT 60,
  updated_at INTEGER NOT NULL DEFAULT 0
);

-- People RoVerify has synchronized in a server (also holds the per-member cooldown timestamp).
CREATE TABLE IF NOT EXISTS guild_members (
  guild_id TEXT NOT NULL,
  discord_user_id TEXT NOT NULL,
  roblox_user_id INTEGER NOT NULL,
  roblox_username TEXT NOT NULL,
  discord_name TEXT NOT NULL DEFAULT '',
  last_sync_at INTEGER NOT NULL,
  last_status TEXT NOT NULL DEFAULT 'ok',
  PRIMARY KEY (guild_id, discord_user_id)
) WITHOUT ROWID;

-- Dashboard login sessions (only a SHA-256 of the cookie token is stored).
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  discord_user_id TEXT NOT NULL,
  username TEXT NOT NULL,
  avatar TEXT,
  csrf TEXT NOT NULL,
  guilds TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions (expires_at);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions (discord_user_id, created_at);
