import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import worker from "../src/index.js";
import { COMMANDS } from "../src/lib/command-defs.js";
import { planSync } from "../src/lib/sync.js";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createBind, updateBind, reorderBinds, listBinds, parseBindInput, bindMatches } from "../src/lib/binds.js";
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
