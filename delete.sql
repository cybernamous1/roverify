-- RoVerify: removes ALL old tables (children first). Run ONCE, then run schema.sql.
-- Only use this on a database with no data you need to keep.
DROP TABLE IF EXISTS active_accounts;
DROP TABLE IF EXISTS sessions;
DROP TABLE IF EXISTS guild_members;
DROP TABLE IF EXISTS guild_settings;
DROP TABLE IF EXISTS binds;
DROP TABLE IF EXISTS group_binds;
DROP TABLE IF EXISTS role_mappings;
DROP TABLE IF EXISTS guild_groups;
DROP TABLE IF EXISTS verification_codes;
DROP TABLE IF EXISTS linked_accounts;
