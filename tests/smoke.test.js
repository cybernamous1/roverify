import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import worker from "../src/index.js";
import { COMMANDS } from "../src/lib/command-defs.js";
import { planSync } from "../src/lib/sync.js";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createBind, updateBind, deleteBind, reorderBinds, listBinds, parseBindInput, bindMatches, bulkUpsertRankBinds } from "../src/lib/binds.js";
import { importGroupRanks, importEmbed, planImport, matchExisting, discordRoleName } from "../src/lib/group-import.js";
import { setActiveAccount, listAccounts, removeAccount } from "../src/lib/accounts.js";
import { parseRobloxId } from "../src/lib/roblox.js";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const env = { DISCORD_PUBLIC_KEY: publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex") };
const signed = (body, { ts = String(Math.floor(Date.now() / 1000)), good = true } = {}) => new Request("https://x.test/interactions", {
  method: "POST", body, headers: { "X-Signature-Timestamp": ts,
    "X-Signature-Ed25519": (good ? sign(null, Buffer.from(ts + body), privateKey) : Buffer.alloc(64)).toString("hex") } });

test("health, PING, and signature rejection (bad, stale, missing key)", async () => {
  assert.equal((await worker.fetch(new Request("https://x.test/health"), env, {})).status, 200);
  assert.deepEqual(await (await worker.fetch(signed('{"type":1}'), env, {})).json(), { type: 1 });
  assert.equal((await worker.fetch(signed('{"type":1}', { good: false }), env, {})).status, 401);
  assert.equal((await worker.fetch(signed('{"type":1}', { ts: "1000" }), env, {})).status, 401);
  assert.equal((await worker.fetch(signed('{"type":1}'), {}, {})).status, 401);
});

test("unsupported/unknown interactions never touch Roblox, D1 or Discord", async () => {
  const body = JSON.stringify({ type: 2, data: { name: "nope" } });
  const res = await (await worker.fetch(signed(body), env, { waitUntil() {} })).json();
  assert.match(res.data.content, /Unknown/);
});

test("registration route: disabled without secret, 401 on wrong token, safe success/failure", async () => {
  const call = (e, init) => worker.fetch(new Request("https://x.test/admin/register-commands", init), e, {});
  assert.equal((await call({}, { method: "POST" })).status, 404);
  assert.equal((await call({ REGISTER_TOKEN: "short" }, { method: "GET" })).status, 404);
  const e = { REGISTER_TOKEN: "t".repeat(40), DISCORD_APPLICATION_ID: "1", DISCORD_BOT_TOKEN: "bot" };
  assert.equal((await call(e, { method: "GET" })).status, 200);
  assert.equal((await call(e, { method: "POST", headers: { authorization: "Bearer wrong" } })).status, 401);
  assert.equal((await call(e, { method: "POST" })).status, 401);

  const realFetch = globalThis.fetch;
  try {
    let sent;
    globalThis.fetch = async (url, init) => { sent = { url, init }; return Response.json(COMMANDS.map(c => ({ name: c.name }))); };
    const ok = await (await call(e, { method: "POST", headers: { authorization: `Bearer ${e.REGISTER_TOKEN}` } })).json();
    assert.equal(ok.registered, COMMANDS.length);
    assert.equal(sent.init.method, "PUT");
    assert.ok(!JSON.stringify(ok).includes("bot"), "response must not echo secrets");
    globalThis.fetch = async () => Response.json({ message: "secret detail" }, { status: 401 });
    const bad = await call(e, { method: "POST", headers: { authorization: `Bearer ${e.REGISTER_TOKEN}` } });
    assert.equal(bad.status, 502);
    assert.ok(!(await bad.text()).includes("secret detail"));
  } finally { globalThis.fetch = realFetch; }
});

test("command definitions are valid; group is admin-gated, sync is not", () => {
  assert.equal(new Set(COMMANDS.map(c => c.name)).size, COMMANDS.length);
  const check = (node, path) => {
    assert.match(node.name, /^[a-z0-9_-]{1,32}$/, path);
    assert.ok(node.description.length >= 1 && node.description.length <= 100, path);
    const opts = node.options ?? [];
    const firstOptional = opts.findIndex(o => !o.required);
    if (firstOptional !== -1 && opts[0].type > 2) assert.ok(opts.slice(firstOptional).every(o => !o.required), `${path} order`);
    opts.forEach(o => check(o, `${path}/${o.name}`));
  };
  COMMANDS.forEach(c => check(c, c.name));
  const by = Object.fromEntries(COMMANDS.map(c => [c.name, c]));
  assert.equal(by.group.default_member_permissions, "32");
  assert.equal(by.sync.default_member_permissions, undefined);
});

// Minimal D1 stand-in over node:sqlite, enough to run the real schema.sql and queries.
function fakeD1() {
  const sql = new DatabaseSync(":memory:");
  sql.exec("PRAGMA foreign_keys = ON");
  sql.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  const stmt = (q, p = []) => ({
    bind: (...args) => stmt(q, args),
    first: async () => sql.prepare(q).get(...p) ?? null,
    all: async () => ({ results: sql.prepare(q).all(...p) }),
    run: async () => { const r = sql.prepare(q).run(...p); return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } }; },
    _exec: () => { const s = sql.prepare(q); if (/^\s*(select|with)/i.test(q)) return { results: s.all(...p) }; const r = s.run(...p); return { results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } }; }
  });
  return { prepare: q => stmt(q), batch: async list => { sql.exec("BEGIN"); try { const out = list.map(s => s._exec()); sql.exec("COMMIT"); return out; } catch (e) { sql.exec("ROLLBACK"); throw e; } }, raw: sql };
}

test("schema applies; binds: duplicates rejected, reorder, custom matching, caps", async () => {
  const env = { DB: fakeD1() };
  const rank = { type: "rank", groupId: 10, groupName: "G", robloxRoleId: 200, roleName: "Officer", roleRank: 50, name: null, matchMode: "all", conditions: null, discordRoleIds: ["111111111111111111", "222222222222222222"] };
  const id1 = await createBind(env, "g1", rank);
  await assert.rejects(() => createBind(env, "g1", rank), /already exists/);
  await createBind(env, "other", rank); // other server is isolated
  const id2 = await createBind(env, "g1", { ...rank, type: "group", robloxRoleId: null, roleName: null, roleRank: null, discordRoleIds: ["333333333333333333"] });
  await reorderBinds(env, "g1", [id2, id1]);
  const list = await listBinds(env, "g1");
  assert.deepEqual(list.map(b => b.id), [id2, id1]);
  assert.deepEqual(list[1].discordRoleIds.length, 2);
  await assert.rejects(() => updateBind(env, "other", id2, rank), /not found/); // cannot touch another server's bind
  const custom = parseBindInput({ type: "custom", name: "Mods", matchMode: "all", discordRoleIds: ["111111111111111111"],
    conditions: [{ group: 10, kind: "rank_between", rank: 10, rank2: 50 }, { group: 20, kind: "member", not: true }] });
  const ms = new Map([[10, { roleId: 5, rank: 30 }]]);
  assert.equal(bindMatches({ ...custom, matchMode: "all" }, ms), true);
  ms.set(20, { roleId: 9, rank: 1 });
  assert.equal(bindMatches({ ...custom, matchMode: "all" }, ms), false);
  assert.equal(bindMatches({ ...custom, matchMode: "any" }, ms), true);
  assert.throws(() => parseBindInput({ type: "rank", groupId: 1, robloxRoleId: 2, discordRoleIds: [] }));
  assert.throws(() => parseBindInput({ type: "custom", name: "x", discordRoleIds: ["111111111111111111"], conditions: [{ group: 1, kind: "rank_gte", rank: 999 }] }));
});

test("multi-account: per-server active account, no deletion on switch, removal cleans selection", async () => {
  const env = { DB: fakeD1() };
  const db = env.DB.raw;
  db.exec("INSERT INTO linked_accounts VALUES ('u1', 1, 'Alt', 1), ('u1', 2, 'Main', 2)");
  let r = await listAccounts(env, "u1", "gA");
  assert.equal(r.ambiguous, true); // two accounts, none selected
  await setActiveAccount(env, "u1", "gA", 2);
  await setActiveAccount(env, "u1", "gB", 1);
  assert.equal((await listAccounts(env, "u1", "gA")).active.id, 2);
  assert.equal((await listAccounts(env, "u1", "gB")).active.id, 1);
  assert.equal((await setActiveAccount(env, "u1", "gA", 2)).changed, false); // no redundant write
  await assert.rejects(() => setActiveAccount(env, "u1", "gA", 99), /not linked/);
  await removeAccount(env, "u1", 2);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM linked_accounts").get().n, 1);
  assert.equal((await listAccounts(env, "u1", "gA")).active.id, 1); // falls back to the only account
  assert.throws(() => db.exec("INSERT INTO linked_accounts VALUES ('u2', 1, 'Alt', 1)"), /UNIQUE/); // Roblox account can't be shared
});

test("sync planning: managed roles only, role ID not rank, priority mode, verified role", () => {
  const b = (id, roles, extra) => ({ id, type: "group", groupId: 10, discordRoleIds: roles, ...extra });
  const binds = [b(1, ["R1"], { type: "rank", robloxRoleId: 200 }), b(2, ["R2"])];
  const all = { binds, settings: { bindMode: "all", verifiedRoleId: "V" } };
  const inGroup = new Map([[10, { roleId: 999, rank: 200 }]]); // same rank number, different role ID
  let p = planSync(all, inGroup);
  assert.deepEqual([...p.wanted].sort(), ["R2", "V"]);
  assert.deepEqual([...p.managed].sort(), ["R1", "R2", "V"]); // unrelated roles are never in `managed`
  p = planSync(all, new Map([[10, { roleId: 200, rank: 5 }]]));
  assert.deepEqual([...p.wanted].sort(), ["R1", "R2", "V"]);
  p = planSync({ binds, settings: { bindMode: "highest", verifiedRoleId: null } }, new Map([[10, { roleId: 200, rank: 5 }]]));
  assert.deepEqual([...p.wanted], ["R1"]);
  p = planSync(all, new Map());
  assert.deepEqual([...p.wanted], ["V"]); // non-member loses bind roles
});

// ---- /group import ------------------------------------------------------------------------------------------------

test("command definitions: /group import takes a group ID plus two optional booleans", () => {
  const group = COMMANDS.find(c => c.name === "group");
  const sub = group.options.find(o => o.name === "import");
  assert.deepEqual(sub.options.map(o => [o.name, o.type, !!o.required]), [["group_id", 3, true], ["include_guest", 5, false], ["sync_existing", 5, false]]);
  assert.equal(group.default_member_permissions, "32"); // still Manage Server only
});

test("import planning: highest rank first, Guest skipped unless asked, names fit Discord, existing roles matched by exact name", () => {
  const roles = [{ id: 1, name: "Guest", rank: 0 }, { id: 2, name: "Member", rank: 1 }, { id: 4, name: "Owner", rank: 255, memberCount: 1 }, { id: 3, name: "  Officer ", rank: 50 }, { id: 9, name: "", rank: 7 }];
  assert.deepEqual(planImport(roles).map(e => e.discordName), ["Owner", "Officer", "Rank 7", "Member"]);
  assert.deepEqual(planImport(roles, { includeGuest: true }).map(e => e.roleRank), [255, 50, 7, 1, 0]);
  assert.equal(discordRoleName({ name: "x".repeat(150), rank: 1 }).length, 100);
  const rc = { canManageRoles: true, botTop: 10, byId: new Map([["g", { id: "g", name: "Owner", position: 0 }], ["a", { id: "a", name: "Owner", position: 3 }],
    ["b", { id: "b", name: "Officer", position: 2, managed: true }], ["c", { id: "c", name: "officer", position: 1 }]]) };
  const plan = matchExisting(planImport(roles), rc, "g");
  assert.equal(plan[0].role.id, "a"); // @everyone never matches, even by name
  assert.equal(plan[1].role, null); // managed roles and different casing do not count as a match
});

test("bulk rank upsert: one batch, rank order = priority, safe re-run, non-destructive, bind cap, server isolation", async () => {
  const env = { DB: fakeD1() };
  const db = env.DB.raw;
  const group = { id: 77, name: "G" };
  const entries = [255, 100, 50].map((rank, i) => ({ robloxRoleId: 10 + i, roleName: `R${rank}`, roleRank: rank, discordRoleId: `11111111111111111${i}` }));
  let out = await bulkUpsertRankBinds(env, "g1", group, entries);
  assert.deepEqual(out.map(e => e.status), ["created", "created", "created"]);
  const list = await listBinds(env, "g1");
  assert.deepEqual(list.map(b => [b.roleRank, b.priority, b.type]), [[255, 1, "rank"], [100, 2, "rank"], [50, 3, "rank"]]);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM guild_groups WHERE guild_id = 'g1' AND group_id = 77").get().n, 1); // group is configured too
  assert.equal((await listBinds(env, "other")).length, 0);

  db.exec("UPDATE binds SET updated_at = 0");
  out = await bulkUpsertRankBinds(env, "g1", group, entries);
  assert.deepEqual(out.map(e => e.status), ["unchanged", "unchanged", "unchanged"]);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM binds WHERE updated_at <> 0").get().n, 0); // nothing rewritten, nothing duplicated

  db.exec(`UPDATE binds SET discord_role_ids = '["222222222222222222"]' WHERE roblox_role_id = 10`); // an admin's own mapping
  out = await bulkUpsertRankBinds(env, "g1", group, entries);
  assert.equal(out[0].status, "updated");
  assert.deepEqual((await listBinds(env, "g1"))[0].discordRoleIds, ["222222222222222222", "111111111111111110"]); // added, not replaced

  for (let i = 0; i < 98; i++) db.prepare("INSERT INTO binds (guild_id, type, priority, name, discord_role_ids, created_at, updated_at) VALUES ('g2', 'custom', ?, ?, '[]', 1, 1)").run(i + 1, `c${i}`);
  out = await bulkUpsertRankBinds(env, "g2", group, entries);
  assert.deepEqual(out.map(e => e.status), ["created", "created", "limit"]); // 98 + 2 = the cap of 100
  assert.equal(db.prepare("SELECT COUNT(*) n FROM binds WHERE guild_id = 'g2'").get().n, 100);
});

// Fake Roblox + Discord. New Discord roles land at position 1 and push the others up, like the real server.
function fakeApis({ guildId, groupId, roblox, roles, botPerms = "268435456", create429 = 0, maxRoles = 250 }) {
  const appId = "900000000000000009", botRole = "800000000000000001";
  const state = { calls: [], created: [], patches: [], roles: [{ id: guildId, name: "@everyone", position: 0 },
    { id: botRole, name: "RoVerify", position: 50, permissions: botPerms, managed: true, tags: { bot_id: appId } }, ...roles].map(r => ({ managed: false, permissions: "0", ...r })), n: 0, create429 };
  const reply = (body, status = 200) => Response.json(body, { status });
  state.fetch = async (url, init = {}) => {
    const u = new URL(url), method = init.method || "GET", path = u.pathname.replace("/api/v10", "");
    state.calls.push(`${method} ${u.host}${path}`);
    if (u.host === "groups.roblox.com") {
      if (path === `/v1/groups/${groupId}`) return reply({ id: groupId, name: "Test Group" });
      if (path === `/v1/groups/${groupId}/roles`) return reply({ groupId, roles: roblox });
    }
    if (u.host === "discord.com") {
      if (path === `/guilds/${guildId}/roles` && method === "GET") return reply(state.roles);
      if (path === `/guilds/${guildId}/members/${appId}`) return reply({ user: { id: appId }, roles: [botRole] });
      if (path === `/guilds/${guildId}`) return reply({ id: guildId, owner_id: "700000000000000001" });
      if (path === `/guilds/${guildId}/roles` && method === "POST") {
        if (state.create429 > 0) { state.create429--; return reply({ message: "rate limited", retry_after: 0.01 }, 429); }
        if (state.roles.length >= maxRoles) return reply({ code: 30005, message: "Maximum number of server roles reached" }, 400);
        const body = JSON.parse(init.body);
        assert.equal(body.permissions, "0"); // imported roles never carry permissions
        state.roles.forEach(r => { if (r.position >= 1) r.position++; });
        const role = { id: `30000000000000${String(++state.n).padStart(4, "0")}`, name: body.name, position: 1, permissions: "0", managed: false };
        state.roles.push(role); state.created.push(body.name);
        return reply(role);
      }
      if (path === `/guilds/${guildId}/roles` && method === "PATCH") {
        const moves = JSON.parse(init.body); state.patches.push(moves);
        for (const m of moves) state.roles.find(r => r.id === m.id).position = m.position;
        return reply(state.roles);
      }
    }
    return reply({ message: "unexpected " + method + " " + url }, 500);
  };
  state.order = () => state.roles.filter(r => !["@everyone", "RoVerify"].includes(r.name)).sort((a, b) => b.position - a.position).map(r => r.name);
  return state;
}
const GROUP_ROLES = [{ id: 1, name: "Guest", rank: 0, memberCount: 0 }, { id: 2, name: "Member", rank: 1, memberCount: 50 },
  { id: 3, name: "Officer", rank: 50, memberCount: 6 }, { id: 4, name: "Admin", rank: 200, memberCount: 2 }, { id: 5, name: "Owner", rank: 255, memberCount: 1 }];
const withApis = async (api, fn) => { const real = globalThis.fetch; globalThis.fetch = api.fetch; try { return await fn(); } finally { globalThis.fetch = real; } };
const discordEnv = () => ({ DB: fakeD1(), DISCORD_BOT_TOKEN: "bot", DISCORD_APPLICATION_ID: "900000000000000009" });

test("import: creates missing roles highest rank first, binds all in rank order, re-run is a no-op", async () => {
  const env = discordEnv(), guildId = "100000000000000001";
  const api = fakeApis({ guildId, groupId: 4001, roblox: GROUP_ROLES, roles: [] });
  const result = await withApis(api, () => importGroupRanks(env, guildId, 4001));
  assert.deepEqual(api.created, ["Owner", "Admin", "Officer", "Member"]); // Guest skipped, highest first
  assert.deepEqual(api.order(), ["Owner", "Admin", "Officer", "Member"]); // Discord hierarchy follows the group's
  assert.equal(api.patches.length, 0); // already in order, nothing to move
  assert.deepEqual([result.counts.created, result.counts.matched, result.counts.binds.created], [4, 0, 4]);
  const binds = await listBinds(env, guildId);
  assert.deepEqual(binds.map(b => [b.roleName, b.roleRank, b.priority]), [["Owner", 255, 1], ["Admin", 200, 2], ["Officer", 50, 3], ["Member", 1, 4]]);
  assert.equal(binds.every(b => b.type === "rank" && b.groupName === "Test Group" && b.discordRoleIds.length === 1), true);

  const again = fakeApis({ guildId, groupId: 4001, roblox: GROUP_ROLES, roles: api.roles.filter(r => !["@everyone", "RoVerify"].includes(r.name)) });
  const second = await withApis(again, () => importGroupRanks(env, guildId, 4001));
  assert.equal(again.calls.some(c => c.startsWith("POST")), false); // nothing created twice
  assert.deepEqual([second.counts.created, second.counts.matched, second.counts.binds.unchanged], [0, 4, 4]);
  assert.equal((await listBinds(env, guildId)).length, 4);
  const embed = importEmbed("https://x.test", second).embeds[0];
  assert.match(embed.fields.find(f => f.name.startsWith("Bound")).value, /Owner.*rank 255.*1 member\b/);
});

test("import: include_guest adds rank 0; roles that already exist are matched and put in rank order without touching other roles", async () => {
  const env = discordEnv(), guildId = "100000000000000002";
  const api = fakeApis({ guildId, groupId: 4002, roblox: GROUP_ROLES, roles: [
    { id: "200000000000000001", name: "Officer", position: 1 }, { id: "200000000000000002", name: "Mod", position: 2 }, { id: "200000000000000003", name: "Member", position: 3 }] });
  const result = await withApis(api, () => importGroupRanks(env, guildId, 4002, { includeGuest: true }));
  assert.deepEqual(api.created, ["Owner", "Admin", "Guest"]);
  assert.equal(result.counts.matched, 2);
  const names = api.order().filter(n => n !== "Mod");
  assert.deepEqual(names, ["Owner", "Admin", "Officer", "Member", "Guest"]);
  assert.equal(api.roles.find(r => r.name === "Mod").position, 5); // unrelated role: only pushed up by the 3 new roles (2 + 3), never moved by the reorder
  assert.equal(api.patches.length, 1);
  assert.ok(result.warnings.some(w => /Guest/.test(w)));
});

test("import: no Manage Roles stops before anything is created; 250-role limit and rate limits are handled", async () => {
  const env = discordEnv();
  let guildId = "100000000000000003";
  let api = fakeApis({ guildId, groupId: 4003, roblox: GROUP_ROLES, roles: [], botPerms: "0" });
  await withApis(api, () => assert.rejects(() => importGroupRanks(env, guildId, 4003), /Manage Roles/));
  assert.equal(api.calls.some(c => c.startsWith("POST")), false);
  assert.equal((await listBinds(env, guildId)).length, 0);

  guildId = "100000000000000004"; // 248 of 250 roles used: room for two
  const filler = Array.from({ length: 246 }, (_, i) => ({ id: `4${String(i).padStart(17, "0")}`, name: `filler ${i}`, position: i + 1 }));
  api = fakeApis({ guildId, groupId: 4004, roblox: GROUP_ROLES, roles: filler });
  const limited = await withApis(api, () => importGroupRanks(env, guildId, 4004));
  assert.deepEqual(api.created, ["Owner", "Admin"]);
  assert.equal(limited.counts.unresolved, 2);
  assert.match(limited.warnings[0], /250-role limit/);
  assert.deepEqual((await listBinds(env, guildId)).map(b => b.roleName), ["Owner", "Admin"]); // only ranks that have a role are bound

  guildId = "100000000000000005"; // one 429, then it works
  api = fakeApis({ guildId, groupId: 4005, roblox: GROUP_ROLES, roles: [], create429: 1 });
  const retried = await withApis(api, () => importGroupRanks(env, guildId, 4005));
  assert.equal(retried.counts.created, 4);
  assert.equal(api.calls.filter(c => c.startsWith("POST")).length, 5);

  guildId = "100000000000000006"; // permanent 429: stops cleanly and reports it
  api = fakeApis({ guildId, groupId: 4006, roblox: GROUP_ROLES, roles: [], create429: 99 });
  await withApis(api, () => assert.rejects(() => importGroupRanks(env, guildId, 4006), /rate-limited/));
});

test("import: warns when my role is below an existing matched role, still saves the bind; double-run guard; sync_existing is bounded", async () => {
  const env = discordEnv(), guildId = "100000000000000007";
  const api = fakeApis({ guildId, groupId: 4007, roblox: GROUP_ROLES, roles: [{ id: "200000000000000009", name: "Owner", position: 99 }] });
  for (const id of [1, 2, 3]) env.DB.raw.prepare("INSERT INTO guild_members VALUES (?, ?, 1, 'x', 'x', 1, 'ok')").run(guildId, `50000000000000000${id}`);
  const seen = [];
  const [result, concurrent] = await withApis(api, async () => {
    const first = importGroupRanks(env, guildId, 4007, { syncExisting: true }, { onProgress: r => seen.push(r.syncing) });
    const second = importGroupRanks(env, guildId, 4007).catch(e => e.message);
    return [await first, await second];
  });
  assert.match(concurrent, /already running/);
  assert.ok(result.warnings.some(w => /My role is not above 1 imported role/.test(w)));
  assert.equal(api.patches.length, 0); // won't reorder roles it can't move
  assert.equal((await listBinds(env, guildId)).some(b => b.roleName === "Owner"), true);
  assert.deepEqual(seen, [true]); // import result shown before the sync ran
  assert.equal(result.sync.total, 3);
  assert.equal(result.sync.attempted + result.sync.remaining, 3);
  assert.equal(result.sync.failed, result.sync.attempted); // none of them has a linked account in this fake DB
  assert.match(importEmbed("https://x.test", result).embeds[0].fields.find(f => f.name === "Member sync").value, /Synced \*\*3\*\* of \*\*3\*\*/);
});

test("dashboard groups API: registered groups are per-server, role refresh bypasses the Roblox cache, manager-only", async () => {
  const { handleApi } = await import("../src/web/api.js");
  const USER = "300000000000000001", APP = "300000000000000099";
  const A = "300000000000000010", B = "300000000000000011", M = "300000000000000012", OUT = "300000000000000013";
  const env = { DB: fakeD1(), DISCORD_APPLICATION_ID: APP, DISCORD_BOT_TOKEN: "bot" };
  const guilds = [A, B, M].map(id => ({ id, name: id, icon: null, perms: "0", owner: false }));
  const tokenHash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("tok")))].map(b => b.toString(16).padStart(2, "0")).join("");
  env.DB.raw.prepare("INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?)").run(tokenHash, USER, "u", null, "csrf", JSON.stringify(guilds), 1, 4102444800);
  env.DB.raw.exec(`INSERT INTO guild_groups (guild_id, group_id, group_name) VALUES ('${A}', 7770001, 'Alpha'), ('${B}', 7770002, 'Beta')`);

  let roleFetches = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    url = String(url);
    let m;
    if ((m = url.match(/discord\.com\/api\/v10\/guilds\/(\d+)\/members\/(\d+)$/))) return Response.json(m[2] === APP ? { roles: [] } : { roles: [], user: { id: m[2] } });
    if ((m = url.match(/discord\.com\/api\/v10\/guilds\/(\d+)\/roles$/))) return Response.json([{ id: m[1], name: "@everyone", permissions: "0", position: 0 }]);
    if ((m = url.match(/discord\.com\/api\/v10\/guilds\/(\d+)$/))) return Response.json({ owner_id: m[1] === M ? "300000000000000777" : USER });
    if ((m = url.match(/groups\.roblox\.com\/v1\/groups\/(\d+)\/roles$/))) { roleFetches++; return Response.json({ roles: [{ id: 5001, name: roleFetches === 1 ? "Cadet" : "Cadet v2", rank: 10, memberCount: 3 }] }); }
    if ((m = url.match(/groups\.roblox\.com\/v1\/groups\/(\d+)$/))) return Response.json({ id: Number(m[1]), name: `Group ${m[1]}` });
    throw new Error("unexpected fetch " + url);
  };
  const call = async path => { const res = await handleApi(new Request("https://x.test" + path, { headers: { cookie: "__Host-rv_session=tok" } }), env, {}, new URL("https://x.test" + path)); return { status: res.status, body: await res.json() }; };
  try {
    // each server only sees its own registered groups
    assert.deepEqual((await call(`/api/guilds/${A}/groups`)).body.groups, [{ id: 7770001, name: "Alpha" }]);
    assert.deepEqual((await call(`/api/guilds/${B}/groups`)).body.groups, [{ id: 7770002, name: "Beta" }]);
    // a server the session is not in, and a server where the user cannot manage, are refused
    assert.equal((await call(`/api/guilds/${OUT}/groups`)).status, 403);
    assert.equal((await call(`/api/guilds/${M}/groups`)).status, 403);
    assert.equal((await call(`/api/guilds/${M}/groups/7770001`)).status, 403);

    // role lookup: manual (unregistered) IDs still work and are flagged; registered ones are flagged configured
    const reg = (await call(`/api/guilds/${A}/groups/7770001`)).body;
    assert.equal(reg.configured, true); assert.equal(reg.refreshed, false);
    assert.deepEqual(reg.roles.map(r => [r.id, r.name, r.rank]), [[5001, "Cadet", 10]]);
    assert.equal((await call(`/api/guilds/${A}/groups/7770001`)).body.configured, true);
    assert.equal(roleFetches, 1, "second lookup of the same group is served from cache");
    assert.equal((await call(`/api/guilds/${A}/groups/7770002`)).body.configured, false, "Beta is not registered for server A");
    assert.equal(roleFetches, 2, "a different group is fetched separately");

    // refresh=1 drops the cache and returns live roles; the next plain lookup sees the new data
    const fresh = (await call(`/api/guilds/${A}/groups/7770001?refresh=1`)).body;
    assert.equal(fresh.refreshed, true); assert.equal(fresh.roles[0].name, "Cadet v2"); assert.equal(roleFetches, 3);
    assert.equal((await call(`/api/guilds/${A}/groups/7770001`)).body.roles[0].name, "Cadet v2");
    assert.equal(roleFetches, 3);

    // read-only: lookups never touch registered groups or binds
    assert.equal(env.DB.raw.prepare("SELECT COUNT(*) n FROM guild_groups").get().n, 2);
    assert.equal(env.DB.raw.prepare("SELECT COUNT(*) n FROM binds").get().n, 0);
  } finally { globalThis.fetch = realFetch; }
});

test("/group remove and /group unbind roblox_role_id: safe removal, rank binds, server isolation, manager-only", async () => {
  const { handleInteraction } = await import("../src/lib/commands.js");
  const env = { DB: fakeD1(), DISCORD_APPLICATION_ID: "400000000000000099" };
  const G = "400000000000000001", OTHER = "400000000000000002", ROLE = "400000000000000010", ROLE2 = "400000000000000011";
  const sub = (name, opts = {}) => ({ type: 1, name, options: Object.entries(opts).map(([n, value]) => ({ name: n, type: 3, value })) });
  const realFetch = globalThis.fetch;
  let reply;
  globalThis.fetch = async (url, init) => { reply = String(init?.body ?? ""); return Response.json({}); };
  const cmd = async (guild, options, perms = "32") => {
    const pending = [];
    handleInteraction({ type: 2, guild_id: guild, token: "t", member: { permissions: perms, user: { id: "400000000000000005" } }, data: { name: "group", options: [options] } }, env, { waitUntil: p => pending.push(p) });
    await Promise.all(pending);
    return reply;
  };
  const groups = guild => env.DB.raw.prepare("SELECT COUNT(*) n FROM guild_groups WHERE guild_id = ? AND group_id = 7771").get(guild).n;
  const base = { groupId: 7771, groupName: "Alpha", robloxRoleId: null, roleName: null, roleRank: null, name: null, matchMode: "all", conditions: null };
  try {
    // schema + definitions
    const defs = COMMANDS.find(c => c.name === "group").options;
    assert.ok(defs.some(o => o.name === "remove"));
    assert.deepEqual(defs.find(o => o.name === "unbind").options.map(o => [o.name, !!o.required]), [["group_id", true], ["discord_role", true], ["roblox_role_id", false]]);

    await createBind(env, G, { ...base, type: "rank", robloxRoleId: 200, roleName: "Officer", roleRank: 50, discordRoleIds: [ROLE, ROLE2] });
    await createBind(env, G, { ...base, type: "group", discordRoleIds: [ROLE] });
    await createBind(env, G, { ...base, groupId: null, type: "custom", name: "C", conditions: [{ group: 7771, kind: "member", not: false, groupName: "Alpha" }], discordRoleIds: [ROLE] });
    env.DB.raw.exec(`INSERT OR IGNORE INTO guild_groups (guild_id, group_id, group_name) VALUES ('${OTHER}', 7771, 'Alpha')`);
    assert.equal(groups(G), 1);

    // manager-only, and refused while any bind (including a Custombind condition) still uses the group
    assert.match(await cmd(G, sub("remove", { group_id: "7771" }), "0"), /Manage Server/);
    assert.match(await cmd(G, sub("remove", { group_id: "7771" })), /still has 3 binds/);
    assert.equal(groups(G), 1);

    // unbind one Discord role from the rank bind: the bind survives with the other role
    assert.match(await cmd(G, sub("unbind", { group_id: "7771", discord_role: ROLE, roblox_role_id: "200" })), /Rank bind removed/);
    assert.deepEqual((await listBinds(env, G)).find(b => b.type === "rank").discordRoleIds, [ROLE2]);
    // wrong role ID / role not on the bind
    assert.match(await cmd(G, sub("unbind", { group_id: "7771", discord_role: ROLE, roblox_role_id: "200" })), /rank bind does not exist/);
    assert.match(await cmd(G, sub("unbind", { group_id: "7771", discord_role: ROLE2, roblox_role_id: "999" })), /rank bind does not exist/);
    // last role removed: rank bind deleted
    await cmd(G, sub("unbind", { group_id: "7771", discord_role: ROLE2, roblox_role_id: "200" }));
    assert.equal((await listBinds(env, G)).filter(b => b.type === "rank").length, 0);
    // original behaviour without roblox_role_id: the Groupbind
    assert.match(await cmd(G, sub("unbind", { group_id: "7771", discord_role: ROLE })), /Group bind removed/);
    assert.equal((await listBinds(env, G)).filter(b => b.type === "group").length, 0);

    // the Custombind still references the group, so removal is still refused
    assert.match(await cmd(G, sub("remove", { group_id: "7771" })), /still has 1 bind\./);
    await deleteBind(env, G, (await listBinds(env, G))[0].id);

    // now it can go; another server's registration of the same group is untouched
    assert.match(await cmd(G, sub("remove", { group_id: "7771" })), /Group removed/);
    assert.equal(groups(G), 0); assert.equal(groups(OTHER), 1);
    assert.match(await cmd(G, sub("remove", { group_id: "7771" })), /not configured/);
  } finally { globalThis.fetch = realFetch; }
});
