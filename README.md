# RoVerify (Cloudflare Workers)

**Verify. Connect. Synchronize.**

A lightweight Roblox-to-Discord utility bot on **Cloudflare Workers** with Discord HTTP Interactions and a native **D1** binding. No Gateway process, no Render, no keep-alive pings, no other backend.

## Commands

- `/account username` — public Roblox account lookup.
- `/verify start username` / `/verify confirm` — link via a temporary code in your Roblox profile description.
- `/unlink [username]` — remove a linked account (username only needed if you linked several). *Re-register commands after updating.*
- `/group add group_id` · `/group list` · `/group remove group_id` — configure groups per server *(Manage Server)*. `remove` refuses while any bind still uses the group; it never deletes binds. The dashboard's New Bind modal lists these groups (manual group ID entry still works and registers the group).
- `/group map group_id roblox_role_id discord_role` — **rank bind**: members with that exact Roblox role ID get the Discord role.
- `/group import group_id [include_guest] [sync_existing]` — **bulk import** *(Manage Server)*: creates a Discord role for every rank of the Roblox group (skipping Guest unless `include_guest`), reuses roles that already have the exact same name, puts them in the group's rank order, and saves a rank bind for each in one batch. Safe to re-run. One run creates up to 33 roles (free-plan request limit); run it again to continue. `sync_existing` then syncs as many members who already synced in this server as one request allows and tells you how many are left (finish with **Sync everyone** on the dashboard). *Re-register commands after updating.*
- `/group bind group_id discord_role` / `/group unbind ...` — **group bind**: every member of the group gets the role, whatever their rank. Both bind types can be used together. `/group unbind group_id discord_role [roblox_role_id]` removes the Discord role from the group bind, or from that Roblox role's rank bind when `roblox_role_id` is given. *Re-register commands after updating.*
- `/sync [member]` — synchronize mapped roles. Anyone can sync themselves; syncing another member needs Manage Server.
- `/gamepass username gamepass_id` — best-effort public inventory check.

All replies are private (ephemeral). Mentions are disabled.

## Cloudflare dashboard setup (no terminal needed)

1. **Create the D1 database:** Storage & Databases → D1 → Create database, name `roverify-db`. Copy its **Database ID**.
2. **Create the tables:** open the database → **Console** → paste `delete.sql` → Run (once; clears the OLD structure), then paste the whole of `schema.sql` → Run. A brand-new empty database needs only `schema.sql`.
3. **Put the Database ID in `wrangler.jsonc`** (`database_id`), commit it. The Worker name there (`roverify`) must match the Worker's name in the dashboard.
4. **Connect the repo** (Workers & Pages → Create → Import a repository). Build command: `npm run build`. Deploy command: `npx wrangler deploy`.
5. **Add secrets:** Worker → Settings → Variables and Secrets → Add, type **Secret** (not Text, or a deploy can overwrite it):
   - `DISCORD_PUBLIC_KEY` (Developer Portal → General Information)
   - `DISCORD_APPLICATION_ID`
   - `DISCORD_BOT_TOKEN`
   - `DISCORD_CLIENT_SECRET` (Developer Portal → OAuth2 → Client Secret) — needed for the dashboard
   - `REGISTER_TOKEN` — 32+ random characters (see below). Optional after step 7.
6. **Interactions Endpoint URL:** Developer Portal → General Information → set to `https://YOUR-WORKER.workers.dev/interactions` and save. Discord sends a signed PING; saving succeeds only if the secrets above are correct.
7. **Register slash commands** (below), then **delete `REGISTER_TOKEN`** to disable the route.
8. **Invite the bot** with scopes `bot` and `applications.commands` and the **Manage Roles** permission. Drag the bot's role **above** every role it must assign. No privileged intents are needed.

## One-time command registration

`/admin/register-commands` is **off by default** (404) and only turns on while a `REGISTER_TOKEN` secret of 32+ characters exists.

1. Create a random token (a password manager works) and save it as the `REGISTER_TOKEN` secret; wait for the secret to apply (redeploy if the dashboard asks).
2. Open `https://YOUR-WORKER.workers.dev/admin/register-commands` in a browser, paste the token, press **Register commands**. It should list the 6 commands.
3. **Delete the `REGISTER_TOKEN` secret.** The route returns 404 again immediately; nothing else changes. Re-create a new token any time you change commands.

Security: the token travels in an `Authorization` header over HTTPS (never in the URL), is compared in constant time, and failed attempts return a generic `401`. Responses never echo secrets or Discord's error bodies (details go to the Worker logs only). Registration is a bulk overwrite, so repeating it never creates duplicates. If a token is ever exposed, delete the secret.

## Behavior notes

- Interactions are verified with Ed25519 (and a 5-minute timestamp window) before the body is parsed. PING is answered; anything unsigned gets 401.
- Every command is acknowledged immediately, then the reply is edited when work finishes (25-second limit, then a clear "took too long" message).
- Roblox, D1 and Discord failures show clear messages; raw errors are logged only (`observability` is enabled — see Worker → Logs).
- Matching uses the Roblox group **role ID**; rank and name are informational. RoVerify only reads Roblox membership; it never changes Roblox ranks. Sync is planned across all groups first, then applies only mapped roles, and does nothing if Roblox returns bad data.
- Before changing roles it checks the Manage Roles permission, the role's position versus the bot's highest role, the target member's position, managed roles, `@everyone` and the server owner, and reports what it cannot do.
- A Roblox account can be linked to one Discord user only (a `UNIQUE` constraint plus a friendly message). If someone loses the Discord account holding a link, it must be unlinked there first.
- Game Pass checks report *ownership record found*, *no record found* or *unable to confirm*. "No record" is not proof of non-ownership; `UserOwnsGamePassAsync()` only runs in-experience. Do not use this as a security gate.

## Local development (optional)

Copy `.dev.vars.example` to `.dev.vars`, then `npx wrangler dev`. `npm test` runs a few offline checks (no credentials).

## Not yet tested against real services

Real Discord signing/endpoint save, slash-command registration, D1, Roblox rate limits and the Game Pass endpoint, and role changes under a real hierarchy. Test in a private server first:
- `/account` · `/verify start` → `/verify confirm` → `/unlink`
- `/group add` → `/group map` and `/group bind` → `/sync` (as a member and as an admin); leave the group and sync again (bind role is removed)
- Bot role below a mapped role (expect a clear refusal)
- A second Discord account claiming the same Roblox account (expect "already linked")


# Web dashboard

Served by the same Worker (static files in `public/` via Workers Assets, API in `src/web/`). Open `https://YOUR-WORKER.workers.dev/`.

**Discord OAuth2 setup:** Developer Portal → your app → OAuth2 → **Redirects** → add `https://YOUR-WORKER.workers.dev/auth/callback` (exactly; add `http://localhost:8787/auth/callback` for local dev). Scopes used: `identify`, `guilds`. Copy the **Client Secret** into the `DISCORD_CLIENT_SECRET` Worker secret. With a custom domain, also set a plain variable `PUBLIC_URL` (e.g. `https://verify.example.com`, no trailing slash) and use that domain in the redirect.

**Features:** server selection · overview with health warnings · Rankbinds / Groupbinds / Custombinds (create, edit, delete, reorder priority, up to 10 Discord roles each; no Assetbinds) · member list · preview/sync one member or everyone · settings (priority mode, verified role, cooldown) · multiple Roblox accounts per Discord user with a **per-server active account**.

**Behavior**
- Sync uses only the selected account (or the only linked one). Switching the active account re-syncs that server immediately. Several accounts and none selected = clear error, nothing changes.
- Only roles referenced by a bind (or the verified role) are ever added/removed; unrelated roles are untouched. A role later removed from every bind is no longer managed and stays on members.
- Priority mode: *stack* (all matches apply) or *highest priority only* (first matching bind in list order).
- Custombind = 1–5 conditions on a Roblox group (member, exact role ID, rank ≥ / ≤ / between, each invertible) combined with ALL or ANY.
- Removing a linked account does not strip roles by itself; they update at that member's next sync.
- "Members" lists people who have synced in that server (the bot has no member-intent, so it cannot enumerate everyone). "Sync everyone" works through that list 3 at a time (free-plan subrequest limit) and skips anyone synced in the last 5+ minutes.

**Security:** Discord permissions (Administrator / Manage Server) are re-checked live via Discord on every manager request (60s cache); the login-time server list is only used to reject strangers. Sessions are random 256-bit tokens in `HttpOnly; Secure; SameSite=Lax; __Host-` cookies, stored hashed in D1 (7 days, max 5 per user); the OAuth access token is revoked right after login and never stored. State-changing calls require same-origin `Origin` and a per-session CSRF header. All queries are parameterized and scoped by `guild_id`. Strict CSP (`script-src 'self'`), no inline scripts, UI built with `textContent`. Roblox verification only reads the public profile description.

**Efficiency:** sessions, Roblox lookups (groups 45s, roles/group info 10m, usernames 5m), Discord roles/permissions (45–60s) and bind config (20s) are cached in Worker memory (per isolate, best effort; no KV). D1 uses batched statements, partial unique indexes prevent duplicate binds, unchanged rows are not rewritten, per-member sync cooldown (default 60s, 30–3600) is stored with the member row, plus in-memory rate limits on API calls.

**Known limits:** in-memory caches/rate limits are per Worker isolate, so a logout or a dashboard edit can take up to ~30s to be seen by another isolate. Not tested against live Discord/Roblox/D1 here (only the schema/SQL logic and offline checks).
