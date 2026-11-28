# RoVerify — Claude implementation instructions

You are polishing the supplied initial RoVerify project. Keep the architecture and product scope lightweight. Do not restart the project from scratch.

## Correct architecture — this is mandatory

- The Discord bot runs on **Cloudflare Workers** using Discord HTTP Interactions.
- Discord sends interaction requests to the Worker endpoint `/interactions`.
- Cloudflare D1 is accessed through the native `env.DB` binding.
- No persistent Discord Gateway client.
- No Render-hosted bot process.
- No Render keep-alive service or cron-job.org requirement for the bot.
- No separate Node.js backend or frontend service (the dashboard is served by the Worker itself), R2, KV, Durable Objects, or extra service.
- A simple `GET /health` endpoint may remain for monitoring, but Workers do not need keep-alive pings.
- Discord interaction signatures must be verified using the application's public key.

## Scope — do not expand

1. Public Roblox account lookup.
2. Roblox account ownership verification and Discord linking/unlinking.
3. Multiple Roblox group configurations per Discord server.
4. Roblox group role ID to Discord role mapping and Discord role synchronization.
5. Best-effort Game Pass ownership lookup only where public Roblox endpoints genuinely support it.

Do not add moderation, tickets, leveling, economy, announcements, AI, analytics, or unrelated features.

## Implementation requirements

- Preserve the small Workers-first structure and native D1 binding.
- Respond to Discord PING interactions correctly.
- Verify Ed25519 signatures before parsing/handling interactions.
- Acknowledge interactions within Discord's approximately 3-second initial response deadline. Defer longer Roblox/D1 operations and edit the original interaction response afterward.
- Use parameterized D1 statements.
- Scope group and role configuration by `guild_id`.
- A Discord user can link one Roblox account; a Roblox account cannot be linked to multiple Discord users.
- Verification uses a short-lived random code placed in the public Roblox profile description. Never request passwords, cookies, or `.ROBLOSECURITY`.
- Match Roblox group roles by actual role ID, not numerical rank. Store rank/name as descriptive information only.
- The bot reads Roblox ranks; it never changes Roblox group ranks.
- Check Discord role hierarchy and bot permissions before role changes.
- Handle Roblox rate limits, endpoint errors, malformed responses, and D1 failures clearly.
- Do not claim Game Pass ownership can always be confirmed externally. `MarketplaceService:UserOwnsGamePassAsync()` is an in-experience API, not a Node/Worker API. Report inconclusive checks honestly.
- Keep secrets in Worker secrets, not source control.

## Testing policy — important

Do NOT repeat the RoShop development/testing cycle.

- No exhaustive test suite.
- No oversized test framework.
- No elaborate mocks or simulations.
- No repeated full rewrites just to satisfy tests.
- Perform only practical basic checks: syntax/import/build, Worker starts locally, health route, Discord signature/PING handling, command registration payload validity, and obvious D1/command logic issues.
- Do not claim real Discord/Roblox/D1 integration testing unless actually performed with valid credentials.
- Once the core features are implemented and basic checks pass, consider the initial build complete. List remaining real-world checks as a short checklist instead of blocking delivery.

## Deliverables

Return the updated project, concise change summary, required Worker secrets/D1 setup, deployment instructions, and known real-world limitations. Preserve the compact architecture and avoid adding dependencies without a clear need.
