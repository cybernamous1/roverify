(() => {
"use strict";
const S = { me: null, csrf: "", appId: "", guilds: null, roles: {}, lastGuild: null, bindPage: {} };
const BINDS_PER_PAGE = 10, MAX_ROLES_PER_BIND = 25; // MAX_ROLES_PER_BIND mirrors src/lib/binds.js (the server enforces the real limit)
const app = document.getElementById("app");
const ICONS = {
  home: "M3 11l9-8 9 8v10a1 1 0 0 1-1 1h-5v-7H9v7H4a1 1 0 0 1-1-1z",
  bind: "M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1",
  people: "M16 11a4 4 0 1 0-8 0 4 4 0 0 0 8 0zM4 21a8 8 0 0 1 16 0",
  sync: "M20 11a8 8 0 0 0-14-4L4 9M4 4v5h5M4 13a8 8 0 0 0 14 4l2-2M20 20v-5h-5",
  gear: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19 12l2-1-2-4-2 1-2-1-1-2h-4l-1 2-2 1-2-1-2 4 2 1v2l-2 1 2 4 2-1 2 1 1 2h4l1-2 2-1 2 1 2-4-2-1z",
  link: "M9 12h6M7 8H6a4 4 0 0 0 0 8h1M17 8h1a4 4 0 0 1 0 8h-1",
  grid: "M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z"
};
const svg = d => { const n = document.createElementNS("http://www.w3.org/2000/svg", "svg"); n.setAttribute("viewBox", "0 0 24 24"); n.setAttribute("fill", "none"); n.setAttribute("stroke", "currentColor"); n.setAttribute("stroke-width", "2"); n.setAttribute("stroke-linecap", "round"); n.setAttribute("stroke-linejoin", "round"); const p = document.createElementNS("http://www.w3.org/2000/svg", "path"); p.setAttribute("d", d); n.appendChild(p); return n; };
const logo = big => h("img", { class: big ? "logo-big" : "logo", src: "/logo.png", alt: "RoVerify" });

function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "value") el.value = v;
    else if (k === "checked" || k === "disabled" || k === "selected") el[k] = !!v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  const add = k => { if (Array.isArray(k)) k.forEach(add); else if (k != null && k !== false) el.appendChild(k instanceof Node ? k : document.createTextNode(String(k))); };
  kids.forEach(add);
  return el;
}
const fmt = ts => ts ? new Date(ts * 1000).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "never";
const store = { get(k) { try { return localStorage.getItem(k); } catch { return null; } }, set(k, v) { try { localStorage.setItem(k, v); } catch { /* ignore */ } } };

function toast(msg, bad) {
  const t = h("div", { class: "toast" + (bad ? " bad" : ""), role: "status" }, msg);
  document.body.appendChild(t); setTimeout(() => t.remove(), bad ? 6000 : 3500);
}
async function api(method, path, body) {
  const res = await fetch(path, { method, credentials: "same-origin", headers: { "content-type": "application/json", "x-csrf-token": S.csrf }, body: body === undefined ? undefined : JSON.stringify(body) });
  let data = null; try { data = await res.json(); } catch { /* none */ }
  if (res.status === 401) { S.me = null; route(); throw new Error("Please log in again."); }
  if (!res.ok) throw new Error(data?.error || `Request failed (${res.status})`);
  return data;
}
const run = async (btn, fn) => { if (btn) btn.disabled = true; try { return await fn(); } catch (e) { toast(e.message, true); } finally { if (btn) btn.disabled = false; } };

// ---- Layout ----------------------------------------------------------------------
const avatarOf = me => me.avatar ? h("img", { src: `https://cdn.discordapp.com/avatars/${me.id}/${me.avatar}.png?size=64`, alt: "" }) : me.name.slice(0, 1).toUpperCase();
const guildIcon = g => g.icon ? h("img", { src: `https://cdn.discordapp.com/icons/${g.id}/${g.icon}.png?size=96`, alt: "" }) : g.name.slice(0, 2).toUpperCase();

function shell(content, guild, active) {
  const top = h("header", { class: "top" },
    h("a", { class: "brand", href: "#/" }, logo(), "RoVerify"), h("span", { class: "spacer" }), topMenu(),
    h("div", { class: "who" }, h("span", { class: "avatar" }, avatarOf(S.me)), h("span", { class: "nm" }, S.me.name),
      h("button", { class: "btn s", onclick: async () => { try { await fetch("/auth/logout", { method: "POST", credentials: "same-origin" }); } catch { /* ignore */ } S.me = null; S.guilds = null; location.hash = "#/"; route(); } }, "Log out")));
  const link = (href, label, icon, key) => h("a", { href, class: active === key ? "on" : "" }, svg(ICONS[icon]), label);
  const nav = h("nav", { class: "nav", "aria-label": "Dashboard" });
  if (guild) {
    const base = `#/g/${guild.id}/`;
    nav.appendChild(h("div", { class: "gname" }, h("span", { class: "avatar" }, guildIcon(guild)), h("span", {}, guild.name)));
    if (guild.canManage) [["overview", "Overview", "home"], ["binds", "Binds", "bind"], ["members", "Members", "people"], ["sync", "Sync", "sync"], ["settings", "Settings", "gear"]].forEach(([k, l, i]) => nav.appendChild(link(base + k, l, i, k)));
    nav.appendChild(link(`#/connections/${guild.id}`, "Accounts", "link", "connections"));
    nav.appendChild(link("#/", "Servers", "grid", "servers"));
  } else {
    nav.appendChild(link("#/", "Servers", "grid", "servers")); nav.appendChild(link("#/connections", "Accounts", "link", "connections"));
  }
  app.replaceChildren(top, h("div", { class: "shell" }, nav, h("main", {}, content)), siteFooter());
}
const ext = (label, href) => h("a", { href, target: "_blank", rel: "noopener" }, label);
const LINKS = [["Documentation", "/docs"], ["Terms of Use", "/terms"], ["Privacy Policy", "/privacy"], ["Discord", "https://discord.gg/VvnW6Rz6EN"], ["Email", "mailto:roverify@gmail.com"]];
const lnk = ([label, href]) => h("a", href.startsWith("mailto:") ? { href } : { href, target: "_blank", rel: "noopener" }, label);
const siteFooter = keep => h("footer", { class: "site-foot" + (keep ? " keep" : "") }, LINKS.map(lnk));
const topMenu = () => h("details", { class: "menu" }, h("summary", { class: "btn s" }, "Menu"), h("div", { class: "pop" }, LINKS.map(lnk)));
document.addEventListener("click", e => document.querySelectorAll("details.menu[open]").forEach(m => { if (!m.contains(e.target) || e.target.closest("a")) m.open = false; }));
const pageHead = (title, ...extra) => h("div", { class: "page-h" }, h("h1", {}, title), h("span", { class: "spacer" }), ...extra);

// ---- Views ------------------------------------------------------------------------
function loginView() {
  const err = new URLSearchParams(location.search).get("error");
  const msgs = { denied: "Login was cancelled.", state: "Login expired. Please try again.", token: "Discord rejected the login. Check the redirect URL setup.", discord: "Could not reach Discord. Try again.", db: "Could not save your session. Try again.", rate: "Too many attempts. Wait a minute." };
  app.replaceChildren(h("div", { class: "hero" }, logo(true),
    h("h1", {}, "Verify. Connect. Synchronize."),
    h("p", { class: "muted" }, "Manage Roblox binds for your Discord community, and choose which Roblox account you use in each server."),
    err ? h("p", { class: "alert bad" }, msgs[err] || "Login failed.") : null,
    h("div", { class: "row" }, h("a", { class: "btn p", href: "/auth/login" }, "Log in with Discord"), h("a", { class: "btn", href: "/docs" }, "How it works")),
    h("p", { class: "muted small" }, "RoVerify never asks for your Roblox password or cookie."),
    h("p", { class: "muted small" }, "By logging in you agree to the ", ext("Terms of Use", "/terms"), " and acknowledge the ", ext("Privacy Policy", "/privacy"), ".")), siteFooter(true));
}

async function loadGuilds(force) {
  if (!S.guilds || force) S.guilds = (await api("GET", "/api/guilds")).guilds;
  return S.guilds;
}
const findGuild = id => (S.guilds || []).find(g => g.id === id);
const inviteUrl = id => `https://discord.com/oauth2/authorize?client_id=${S.appId}&scope=bot+applications.commands&permissions=268435456&guild_id=${id}&disable_guild_select=true`;

async function serversView() {
  shell(h("p", { class: "muted" }, "Loading servers…"), null, "servers");
  const guilds = await loadGuilds(true);
  const cards = guilds.map(g => h("div", { class: "card stack" },
    h("div", { class: "guild" }, h("span", { class: "gi" }, guildIcon(g)), h("div", {}, h("h3", {}, g.name), h("span", { class: "badge" + (g.canManage ? "" : " gray") }, g.canManage ? "Manager" : "Member"))),
    g.botPresent
      ? h("div", { class: "row" }, g.canManage ? h("a", { class: "btn p", href: `#/g/${g.id}/overview`, onclick: () => store.set("rv_guild", g.id) }, "Open dashboard") : null,
          h("a", { class: "btn", href: `#/connections/${g.id}`, onclick: () => store.set("rv_guild", g.id) }, "My account here"))
      : h("a", { class: "btn", href: inviteUrl(g.id), target: "_blank", rel: "noopener" }, "Invite RoVerify")));
  shell(h("div", {}, pageHead("Your communities"),
    guilds.length ? h("div", { class: "grid" }, cards) : h("p", { class: "card muted" }, "No shared servers found. Invite RoVerify to a server you manage, then log in again to refresh this list.")), null, "servers");
}

async function overviewView(g) {
  const root = h("div", {}, pageHead("Overview")); shell(root, g, "overview");
  const o = await api("GET", `/api/guilds/${g.id}/overview`);
  const tile = (n, l) => h("div", { class: "tile" }, h("b", {}, String(n)), h("span", { class: "muted" }, l));
  root.append(
    o.warnings.length ? h("div", { class: "stack", style: null }, o.warnings.map(w => h("div", { class: "alert" }, w))) : h("div", { class: "alert ok" }, "RoVerify can manage every role used by your binds."),
    h("p", {}), h("div", { class: "grid" }, tile(o.counts.rank, "Rankbinds"), tile(o.counts.group, "Groupbinds"), tile(o.counts.custom, "Custombinds"), tile(o.members, "Synced members")),
    h("p", {}), h("div", { class: "card stack" }, h("h2", {}, "How it works"),
      h("p", { class: "muted" }, `Priority mode: ${o.settings.bindMode === "highest" ? "highest-priority match only" : "all matching binds stack"} · Self-sync cooldown: ${o.settings.syncCooldown}s · Last sync: ${fmt(o.lastSync)}`),
      h("p", { class: "muted" }, "Members sync with the Roblox account they selected for this server. RoVerify only adds or removes roles used by your binds and never touches other roles. Keep RoVerify's role above every role it manages."),
      h("div", { class: "row" }, h("a", { class: "btn p", href: `#/g/${g.id}/binds` }, "Manage binds"), h("a", { class: "btn", href: `#/g/${g.id}/settings` }, "Settings"))));
}

async function getRoles(gid) { return S.roles[gid] || (S.roles[gid] = (await api("GET", `/api/guilds/${gid}/roles`)).roles); }
const roleChip = (roles, id) => { const r = roles.find(x => x.id === id); const dot = h("span", { class: "dot" }); if (r?.color) dot.style.setProperty("background", r.color); return h("span", { class: "chip" }, dot, r ? r.name : "deleted role"); };
const KIND = { member: "is a member", role: "has role ID", rank_gte: "rank ≥", rank_lte: "rank ≤", rank_between: "rank between" };
const bindTitle = b => b.type === "rank" ? `${b.groupName || b.groupId} › ${b.roleName || b.robloxRoleId} (rank ${b.roleRank ?? "?"})` : b.type === "group" ? `Any member of ${b.groupName || b.groupId}` : b.name;
const condText = c => `${c.not ? "NOT " : ""}${c.groupName || c.group}: ${KIND[c.kind]}${c.kind === "role" ? " " + c.roleId : c.kind === "rank_between" ? ` ${c.rank}–${c.rank2}` : c.rank != null ? " " + c.rank : ""}`;

async function bindsView(g) {
  const root = h("div", {}, pageHead("Binds")); shell(root, g, "binds");
  const [{ binds }, roles] = await Promise.all([api("GET", `/api/guilds/${g.id}/binds`), getRoles(g.id)]);
  const reload = () => bindsView(g);
  // The page follows a bind that moves across a page boundary; a newly created bind (lowest priority) jumps to the last page.
  const move = async (i, d) => { const ids = binds.map(b => b.id); [ids[i], ids[i + d]] = [ids[i + d], ids[i]]; try { await api("POST", `/api/guilds/${g.id}/binds/reorder`, { ids }); S.bindPage[g.id] = Math.floor((i + d) / BINDS_PER_PAGE) + 1; reload(); } catch (e) { toast(e.message, true); } };
  root.querySelector(".page-h").append(h("button", { class: "btn p", onclick: () => bindEditor(g, roles, null, () => { S.bindPage[g.id] = Infinity; reload(); }) }, "+ New bind"));
  root.append(h("p", { class: "muted small" }, "Top of the list = highest priority. Rankbinds match an exact Roblox group role, Groupbinds match any member, Custombinds combine rank conditions."));
  if (!binds.length) { root.append(h("div", { class: "card muted" }, "No binds yet. Create your first one to start assigning roles.")); return; }
  // `i` is the bind's position in the whole list (its priority), not its position on the page.
  const card = (b, i) => h("div", { class: "card bind" },
    h("span", { class: "prio", title: "Priority" }, String(i + 1)),
    h("div", { class: "stack", style: null }, h("div", { class: "row" }, h("span", { class: "badge" + (b.type === "custom" ? " warn" : b.type === "group" ? " gray" : "") }, b.type === "rank" ? "Rankbind" : b.type === "group" ? "Groupbind" : "Custombind"), h("strong", {}, bindTitle(b))),
      b.type === "custom" ? h("div", { class: "muted small" }, `Match ${b.matchMode === "any" ? "ANY" : "ALL"}: ` + b.conditions.map(condText).join(" · ")) : null,
      h("div", { class: "row" }, "→", b.discordRoleIds.map(id => roleChip(roles, id))),
      b.nickname ? h("div", { class: "muted small" }, `Nickname: ${b.nickname}`) : null),
    h("div", { class: "acts" },
      h("button", { class: "btn s", disabled: i === 0, "aria-label": "Move up", onclick: () => move(i, -1) }, "▲"),
      h("button", { class: "btn s", disabled: i === binds.length - 1, "aria-label": "Move down", onclick: () => move(i, 1) }, "▼"),
      h("button", { class: "btn s", onclick: () => bindEditor(g, roles, b, reload) }, "Edit"),
      h("button", { class: "btn s d", onclick: async e => { if (!confirm("Delete this bind? Members keep roles until their next sync.")) return; await run(e.target, async () => { await api("DELETE", `/api/guilds/${g.id}/binds/${b.id}`); toast("Bind deleted."); reload(); }); } }, "Delete")));
  const list = h("div", { class: "stack" }), pager = h("div", { class: "pager" });
  const pageNumbers = (page, pages) => { // up to 7 pages: every number. More: 1 … 12 13 14 … 25, so the row stays short on phones
    const keep = pages <= 7 ? Array.from({ length: pages }, (_, i) => i + 1)
      : [...new Set([1, pages, page - 1, page, page + 1].filter(n => n >= 1 && n <= pages))].sort((a, b) => a - b);
    return keep.flatMap((n, k) => { const gap = k ? n - keep[k - 1] : 1; return gap > 2 ? ["…", n] : gap === 2 ? [n - 1, n] : [n]; });
  };
  const render = () => {
    const pages = Math.max(1, Math.ceil(binds.length / BINDS_PER_PAGE));
    const page = S.bindPage[g.id] = Math.min(Math.max(1, S.bindPage[g.id] || 1), pages);
    const start = (page - 1) * BINDS_PER_PAGE, end = Math.min(binds.length, start + BINDS_PER_PAGE);
    list.replaceChildren(...binds.slice(start, end).map((b, k) => card(b, start + k)));
    pager.replaceChildren(...(pages < 2 ? [] : [
      h("nav", { class: "pager-btns", "aria-label": "Bind pages" }, pageNumbers(page, pages).map(n => n === "…" ? h("span", { class: "muted", "aria-hidden": "true" }, "…")
        : h("button", { class: "btn s" + (n === page ? " p" : ""), "aria-label": `Page ${n}`, "aria-current": n === page ? "page" : null,
            onclick: () => { S.bindPage[g.id] = n; render(); list.scrollIntoView?.({ block: "start" }); } }, String(n)))),
      h("span", { class: "muted small" }, `Showing ${start + 1}–${end} of ${binds.length}`)]));
  };
  render();
  root.append(list, pager);
}

function modal(title, body, footer) {
  const bg = h("div", { class: "modal-bg", onclick: e => { if (e.target === bg) bg.remove(); } });
  bg.appendChild(h("div", { class: "modal stack", role: "dialog", "aria-modal": "true" }, h("div", { class: "row" }, h("h2", {}, title), h("span", { class: "spacer" }), h("button", { class: "btn s", onclick: () => bg.remove() }, "Close")), body, footer));
  document.body.appendChild(bg); return bg;
}

function bindEditor(g, roles, existing, done) {
  const st = { type: existing?.type || "rank", groupId: existing?.groupId || "", roleId: existing?.robloxRoleId || "", groupRoles: [], name: existing?.name || "", mode: existing?.matchMode || "all",
    conds: existing?.conditions ? existing.conditions.map(c => ({ ...c })) : [{ group: "", kind: "member", not: false }], picked: new Set(existing?.discordRoleIds || []), nickname: existing?.nickname || "",
    groups: [], manual: false, loading: false, error: "", loadedFor: null, fresh: false, configured: null, req: 0, roleOpen: false, focusRole: "" };
  const body = h("div", { class: "stack" });
  const bg = modal(existing ? "Edit bind" : "New bind", body, null);
  // One loader for Rankbinds and Groupbinds, whether the group came from the registered-groups list or was typed in.
  // `refresh` (the Load roles / Check button) bypasses the server's 10-minute Roblox cache; picking a group does not.
  const sameAsExisting = id => !!existing && String(existing.groupId) === String(id);
  function pickGroup(id) { // switching groups drops the old group's roles; the saved role is only kept for the bind's own group
    st.groupId = String(id); st.groupRoles = []; st.groupName = ""; st.loadedFor = null; st.error = ""; st.configured = null; st.loading = false; st.roleOpen = false; st.req++;
    st.roleId = sameAsExisting(id) && existing.robloxRoleId ? existing.robloxRoleId : "";
  }
  async function loadGroup(refresh) {
    const id = String(st.groupId || "").trim();
    if (!/^[1-9]\d{0,14}$/.test(id)) { st.error = "Enter a numeric group ID."; return draw(); }
    if (id !== st.loadedFor) pickGroup(id);
    const req = ++st.req;
    st.loading = true; st.error = ""; draw();
    try {
      const grp = await api("GET", `/api/guilds/${g.id}/groups/${id}${refresh ? "?refresh=1" : ""}`);
      if (req !== st.req) return; // a newer pick or load replaced this one
      Object.assign(st, { groupRoles: grp.roles, groupName: grp.name, loadedFor: id, fresh: !!grp.refreshed, configured: grp.configured });
      if (refresh) toast(`Loaded ${grp.name}`);
    } catch (e) { if (req === st.req) st.error = e.message; }
    finally { if (req === st.req) { st.loading = false; draw(); } }
  }
  function draw() {
    const parts = [];
    let pickerTrigger = null, pickerList = null;
    if (!existing) parts.push(h("div", { class: "seg" }, [["rank", "Rankbind"], ["group", "Groupbind"], ["custom", "Custombind"]].map(([k, l]) => h("button", { class: st.type === k ? "on" : "", onclick: () => { st.type = k; draw(); } }, l))));
    if (st.type !== "custom") {
      const loaded = st.loadedFor === String(st.groupId);
      const showManual = st.manual || !st.groups.length;
      const rankText = r => (r.rank != null && Number.isFinite(Number(r.rank)) ? ` · Rank ${r.rank}` : "");
      parts.push(h("div", { class: "field" }, h("label", {}, st.groups.length ? "Roblox group" : "Roblox group ID"),
        st.groups.length ? h("select", { disabled: st.loading, onchange: e => { const v = e.target.value; st.manual = v === "__manual"; pickGroup(st.manual ? "" : v); draw(); if (v && !st.manual) loadGroup(false); } },
          h("option", { value: "" }, "Choose a registered group…"),
          st.groups.map(x => h("option", { value: x.id, selected: !showManual && String(x.id) === String(st.groupId) }, `${x.name} (ID ${x.id})`)),
          h("option", { value: "__manual", selected: showManual }, "Other group ID…")) : null,
        h("div", { class: "row" },
          showManual ? h("input", { type: "text", inputmode: "numeric", value: st.groupId, placeholder: "e.g. 1234567", oninput: e => { st.groupId = e.target.value.trim(); }, style: null }) : null,
          h("button", { class: "btn", disabled: st.loading || !String(st.groupId), onclick: () => loadGroup(true) }, st.loading ? "Loading…" : st.type === "rank" ? "Load roles" : "Check")),
        st.groups.length ? null : h("span", { class: "muted small" }, "No groups are registered for this server yet. Use /group add in Discord, or enter a group ID here (saving a bind registers it)."),
        st.loading ? h("span", { class: "muted small" }, "Loading roles from Roblox…") : null,
        st.error ? h("div", { class: "alert bad" }, st.error) : null,
        loaded && !st.loading ? h("span", { class: "muted small" }, `${st.groupName} · group ID ${st.groupId} · ${st.groupRoles.length} role${st.groupRoles.length === 1 ? "" : "s"} · ${st.fresh ? "fetched from Roblox just now" : "may be up to 10 minutes old. Press the button for the latest"}`) : null,
        loaded && !st.loading && st.configured === false ? h("span", { class: "muted small" }, "This group is not registered for this server yet. Saving a bind registers it, the same as /group add.") : null));
      if (st.type === "rank") {
        const roleIdNum = Number(st.roleId) || 0;
        const live = loaded ? st.groupRoles : [];
        const chosen = live.find(r => r.id === roleIdNum);
        // The saved role stays selectable (and flagged) so refreshing roles never silently drops an existing bind's role.
        const saved = !chosen && roleIdNum && sameAsExisting(st.groupId) && existing.robloxRoleId === roleIdNum ? existing : null;
        // Same data and selection as before (st.roleId = the exact Roblox role ID); only the presentation changed.
        // Name is the primary text, Rank and Role ID are small secondary text. Names are shown exactly as Roblox returns them,
        // so separator-style roles (for example "━━━ Staff ━━━") are ordinary selectable entries.
        const items = [
          ...(saved ? [{ id: saved.robloxRoleId, name: saved.roleName, rank: saved.roleRank, tag: loaded ? "No longer in this group" : "Saved", warn: loaded }] : []),
          ...live.map(r => ({ id: r.id, name: r.name, rank: r.rank }))
        ];
        const current = items.find(x => x.id === roleIdNum);
        const symbolsOnly = name => { const t = String(name ?? "").trim(); return !!t && !/[\p{L}\p{N}]/u.test(t); };
        const roleBody = x => [
          h("span", { class: "rpick-name" }, String(x.name ?? "").trim() || "(unnamed role)",
            symbolsOnly(x.name) ? h("span", { class: "badge gray" }, "Separator") : null,
            x.tag ? h("span", { class: "badge" + (x.warn ? " warn" : "") }, x.tag) : null),
          h("span", { class: "rpick-meta" }, rankText(x) ? h("span", {}, `Rank ${x.rank}`) : null, h("span", {}, `Role ID ${x.id}`))
        ];
        const open = st.roleOpen && !st.loading && items.length > 0;
        const closePicker = () => { st.roleOpen = false; st.focusRole = "trigger"; draw(); };
        const navKeys = e => {
          if (e.key === "Escape") return closePicker();
          if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
          e.preventDefault();
          const opts = [...e.currentTarget.children], i = opts.indexOf(e.target);
          const next = e.key === "Home" ? 0 : e.key === "End" ? opts.length - 1 : Math.max(0, Math.min(opts.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)));
          opts[next]?.focus();
        };
        pickerTrigger = h("button", { type: "button", class: "rpick-btn", "aria-haspopup": "listbox", "aria-expanded": String(open), disabled: st.loading || !items.length,
          onclick: () => { st.roleOpen = !open; st.focusRole = open ? "trigger" : "option"; draw(); } },
          current ? h("span", { class: "rpick-cur" }, roleBody(current)) : h("span", { class: "muted" }, st.loading ? "Loading roles…" : items.length ? "Choose a role…" : "Load the group first"),
          h("span", { class: "rpick-caret", "aria-hidden": "true" }, "▾"));
        if (open) pickerList = h("div", { class: "rpick-list", role: "listbox", "aria-label": "Roblox group roles", onkeydown: navKeys },
          items.map(x => h("button", { type: "button", class: "rpick-opt", role: "option", "aria-selected": String(x.id === roleIdNum), onclick: () => { st.roleId = x.id; st.roleOpen = false; st.focusRole = "trigger"; draw(); } }, roleBody(x))));
        parts.push(h("div", { class: "field" }, h("label", {}, "Roblox group role"), h("div", { class: "rpick" }, pickerTrigger, pickerList),
          chosen ? h("span", { class: "muted small" }, `Role ID ${chosen.id} is the unique ID this bind matches on.${rankText(chosen) ? ` Rank ${chosen.rank} is Roblox's 0–255 ordering, shown for reference.` : ""}`) : null,
          saved && loaded && !st.loading ? h("div", { class: "alert bad" }, `"${saved.roleName}" (Role ID ${saved.robloxRoleId}) is not listed in this group on Roblox${st.fresh ? "" : " (data may be outdated, press Load roles to confirm)"}. The bind is unchanged, but saving it will fail until you choose an existing role.`) : null));
      }
    } else {
      parts.push(h("div", { class: "field" }, h("label", {}, "Name"), h("input", { type: "text", maxlength: "40", value: st.name, oninput: e => { st.name = e.target.value; } })));
      parts.push(h("div", { class: "field" }, h("label", {}, "Give the roles when…"), h("select", { onchange: e => { st.mode = e.target.value; } },
        h("option", { value: "all", selected: st.mode === "all" }, "ALL conditions match"), h("option", { value: "any", selected: st.mode === "any" }, "ANY condition matches"))));
      st.conds.forEach((c, i) => parts.push(h("div", { class: "cond" },
        h("div", { class: "field" }, h("label", {}, "Group ID"), h("input", { type: "text", inputmode: "numeric", value: c.group, oninput: e => { c.group = e.target.value.trim(); } })),
        h("div", { class: "field" }, h("label", {}, "Condition"), h("select", { onchange: e => { c.kind = e.target.value; draw(); } }, Object.entries(KIND).map(([k, l]) => h("option", { value: k, selected: c.kind === k }, l)))),
        c.kind === "role" ? h("div", { class: "field" }, h("label", {}, "Role ID"), h("input", { type: "text", inputmode: "numeric", value: c.roleId || "", oninput: e => { c.roleId = e.target.value.trim(); } })) : null,
        ["rank_gte", "rank_lte", "rank_between"].includes(c.kind) ? h("div", { class: "field" }, h("label", {}, c.kind === "rank_between" ? "Min rank (1-255)" : "Rank (1-255)"), h("input", { type: "number", min: "1", max: "255", value: c.rank ?? "", oninput: e => { c.rank = e.target.value; } })) : null,
        c.kind === "rank_between" ? h("div", { class: "field" }, h("label", {}, "Max rank"), h("input", { type: "number", min: "1", max: "255", value: c.rank2 ?? "", oninput: e => { c.rank2 = e.target.value; } })) : null,
        h("label", { class: "row full" }, h("input", { type: "checkbox", checked: c.not, onchange: e => { c.not = e.target.checked; } }), "Invert (NOT)"),
        st.conds.length > 1 ? h("button", { class: "btn s d full", onclick: () => { st.conds.splice(i, 1); draw(); } }, "Remove condition") : null)));
      if (st.conds.length < 5) parts.push(h("button", { class: "btn", onclick: () => { st.conds.push({ group: "", kind: "member", not: false }); draw(); } }, "+ Add condition"));
    }
    parts.push(h("div", { class: "field" }, h("span", { class: "lbl" }, `Discord roles to assign (${st.picked.size}/${MAX_ROLES_PER_BIND})`), h("div", { class: "roles" }, roles.map(r => {
      const dot = h("span", { class: "dot" }); if (r.color) dot.style.setProperty("background", r.color);
      return h("label", { class: r.problem ? "off" : "", title: r.problem || "" }, h("input", { type: "checkbox", disabled: !!r.problem, checked: st.picked.has(r.id), onchange: e => { e.target.checked ? st.picked.add(r.id) : st.picked.delete(r.id); } }), dot, r.name);
    })), h("span", { class: "muted small" }, "Greyed-out roles are above RoVerify's role, managed by an integration, or RoVerify lacks Manage Roles.")));
    parts.push(h("div", { class: "field" }, h("label", {}, "Nickname (optional)"),
      h("input", { type: "text", maxlength: "60", placeholder: "e.g. [Cadet] {roblox}", value: st.nickname, oninput: e => { st.nickname = e.target.value; } }),
      h("span", { class: "muted small" }, "{roblox} = Roblox username, {name} = Discord name. Needs the Manage Nicknames permission. If several binds match, the highest-priority bind with a nickname is used. Leave empty to leave nicknames unchanged.")));
    const save = h("button", { class: "btn p", onclick: e => run(e.target, async () => {
      const payload = { type: st.type, discordRoleIds: [...st.picked], nickname: st.nickname };
      if (st.type !== "custom") payload.groupId = st.groupId;
      if (st.type === "rank") payload.robloxRoleId = st.roleId;
      if (st.type === "custom") { payload.name = st.name; payload.matchMode = st.mode; payload.conditions = st.conds.map(c => ({ group: c.group, kind: c.kind, not: !!c.not, roleId: c.roleId, rank: c.rank, rank2: c.rank2 })); }
      await api(existing ? "PUT" : "POST", `/api/guilds/${g.id}/binds${existing ? "/" + existing.id : ""}`, payload);
      bg.remove(); toast("Bind saved."); done();
    }) }, "Save bind");
    body.replaceChildren(...parts, h("div", { class: "row" }, save, h("button", { class: "btn", onclick: () => bg.remove() }, "Cancel")));
    if (st.focusRole) { (st.focusRole === "option" ? pickerList?.querySelector("[aria-selected=true]") || pickerList?.firstChild : pickerTrigger)?.focus?.(); st.focusRole = ""; }
  }
  draw();
  (async () => { // registered groups for this server (read-only); on failure the modal behaves exactly as before, with manual entry only
    try { st.groups = (await api("GET", `/api/guilds/${g.id}/groups`)).groups; } catch { st.groups = []; }
    st.manual = !!st.groupId && !st.groups.some(x => String(x.id) === String(st.groupId));
    if (existing && st.type === "rank") loadGroup(false); else draw();
  })();
}

async function membersView(g) {
  const root = h("div", {}, pageHead("Members")); shell(root, g, "members");
  let q = "", page = 0;
  const list = h("div", { class: "card" });
  const load = async () => {
    try {
      const d = await api("GET", `/api/guilds/${g.id}/members?q=${encodeURIComponent(q)}&page=${page}`);
      const rows = d.members.map(m => h("tr", {}, h("td", {}, h("strong", {}, m.name || "—"), h("div", { class: "muted small mono" }, m.userId)), h("td", {}, "@" + m.robloxName), h("td", {}, h("span", { class: "badge" + (m.status === "ok" ? "" : " warn") }, m.status), h("div", { class: "muted small" }, fmt(m.lastSync))),
        h("td", {}, h("button", { class: "btn s", onclick: e => run(e.target, async () => { const r = await api("POST", `/api/guilds/${g.id}/sync/member`, { userId: m.userId }); toast(`Synced: +${r.added.length} / −${r.removed.length}`); load(); }) }, "Sync"))));
      list.replaceChildren(d.members.length ? h("table", { class: "resp" }, h("thead", {}, h("tr", {}, h("th", {}, "Discord"), h("th", {}, "Roblox"), h("th", {}, "Last sync"), h("th", {}, ""))), h("tbody", {}, rows)) : h("p", { class: "muted" }, "No members found. Members appear here after they sync in this server."),
        h("div", { class: "row" }, h("button", { class: "btn s", disabled: page === 0, onclick: () => { page--; load(); } }, "← Prev"), h("button", { class: "btn s", disabled: !d.hasMore, onclick: () => { page++; load(); } }, "Next →")));
    } catch (e) { toast(e.message, true); }
  };
  let timer; root.append(h("div", { class: "field" }, h("input", { type: "search", placeholder: "Search Discord name, Roblox name or Discord ID", oninput: e => { clearTimeout(timer); timer = setTimeout(() => { q = e.target.value.trim(); page = 0; load(); }, 350); } })), h("p", {}), list);
  load();
}

function resultPanel(r) {
  return h("div", { class: "card stack" }, h("strong", {}, `${r.dryRun ? "Preview" : "Result"} · @${r.account.username}`), r.report.map(l => h("div", { class: "muted" }, l)),
    r.added.length ? h("div", { class: "row" }, h("span", { class: "badge" }, r.dryRun ? "Would add" : "Added"), r.added.map(n => h("span", { class: "chip" }, n))) : null,
    r.removed.length ? h("div", { class: "row" }, h("span", { class: "badge bad" }, r.dryRun ? "Would remove" : "Removed"), r.removed.map(n => h("span", { class: "chip" }, n))) : null,
    r.nickname ? h("div", { class: "row" }, h("span", { class: "badge" }, r.dryRun ? "Would set nickname" : "Nickname set"), h("span", { class: "chip" }, r.nickname)) : null,
    r.problems.map(p => h("div", { class: "alert" }, p)), !r.bypassed && !r.added.length && !r.removed.length && !r.nickname && !r.problems.length ? h("div", { class: "alert ok" }, "No role changes needed.") : null);
}

async function syncView(g) {
  const root = h("div", {}, pageHead("Synchronization")); shell(root, g, "sync");
  const out = h("div", {}), log = h("div", { class: "stack" });
  const input = h("input", { type: "text", inputmode: "numeric", placeholder: "Discord user ID", maxlength: "20" });
  const call = (btn, kind) => run(btn, async () => { out.replaceChildren(resultPanel(await api("POST", `/api/guilds/${g.id}/sync/${kind}`, { userId: input.value.trim() }))); });
  let busy = false;
  const bulk = h("button", { class: "btn p", onclick: async e => {
    if (busy) return; busy = true; e.target.disabled = true; log.replaceChildren(); let cursor = null, total = 0;
    try {
      for (let i = 0; i < 100; i++) {
        const d = await api("POST", `/api/guilds/${g.id}/sync/bulk`, { cursor });
        d.processed.forEach(p => { total++; log.appendChild(h("div", { class: "row small" }, h("span", { class: "badge" + (p.status === "ok" ? "" : " warn") }, p.status), `${p.name || p.userId}: +${p.added} / −${p.removed}${p.note ? " · " + p.note : ""}`)); });
        cursor = d.cursor; if (d.done || d.rateLimited) { if (d.rateLimited) toast("Discord rate limit hit. Run again in a minute.", true); break; }
      }
      toast(`Finished: ${total} member(s) processed.`);
    } catch (err) { toast(err.message, true); } finally { busy = false; e.target.disabled = false; }
  } }, "Sync all known members");
  root.append(h("div", { class: "stack" },
    h("div", { class: "card stack" }, h("h2", {}, "Check or sync one member"), h("p", { class: "muted small" }, "Uses the Roblox account the member selected for this server. Preview changes nothing."),
      h("div", { class: "row" }, h("div", { class: "field", style: null }, input), h("button", { class: "btn", onclick: e => call(e.target, "preview") }, "Preview"), h("button", { class: "btn p", onclick: e => call(e.target, "member") }, "Sync now")), out),
    h("div", { class: "card stack" }, h("h2", {}, "Sync everyone"), h("p", { class: "muted small" }, "Processes members who have synced here before, a few at a time. Anyone synced in the last 5 minutes is skipped. Members who never synced are updated when they sync themselves."), bulk, log)));
}

async function settingsView(g) {
  const root = h("div", {}, pageHead("Settings")); shell(root, g, "settings");
  const [s, roles] = await Promise.all([api("GET", `/api/guilds/${g.id}/settings`), getRoles(g.id)]);
  const st = { ...s };
  root.append(h("div", { class: "card stack" },
    h("div", { class: "field" }, h("label", {}, "When several binds match"), h("select", { onchange: e => { st.bindMode = e.target.value; } },
      h("option", { value: "all", selected: st.bindMode === "all" }, "Stack: give roles from every matching bind"), h("option", { value: "highest", selected: st.bindMode === "highest" }, "Highest priority only: first matching bind wins"))),
    h("div", { class: "field" }, h("label", {}, "Verified role (optional)"), h("select", { onchange: e => { st.verifiedRoleId = e.target.value || null; } },
      h("option", { value: "" }, "None"), roles.map(r => h("option", { value: r.id, disabled: !!r.problem, selected: r.id === st.verifiedRoleId }, r.name + (r.problem ? " (unavailable)" : ""))))),
    h("div", { class: "field" }, h("label", {}, "Bypass role (optional)"), h("select", { onchange: e => { st.bypassRoleId = e.target.value || null; } },
      h("option", { value: "" }, "None"), roles.map(r => h("option", { value: r.id, selected: r.id === st.bypassRoleId }, r.name))),
      h("span", { class: "muted small" }, "Members with this role are skipped by synchronization: RoVerify will not add or remove any roles or change their nickname.")),
    h("div", { class: "field" }, h("label", {}, "Self-sync cooldown (seconds, 30–3600)"), h("input", { type: "number", min: "30", max: "3600", value: st.syncCooldown, oninput: e => { st.syncCooldown = e.target.value; } })),
    h("button", { class: "btn p", onclick: e => run(e.target, async () => { Object.assign(st, await api("PUT", `/api/guilds/${g.id}/settings`, st)); toast("Settings saved."); }) }, "Save settings")));
}

async function connectionsView(gid) {
  const guilds = await loadGuilds();
  const usable = guilds.filter(x => x.botPresent);
  const g = findGuild(gid) || findGuild(store.get("rv_guild")) || usable[0] || null;
  const gg = g && g.botPresent ? g : null;
  const root = h("div", {}, pageHead("Roblox accounts")); shell(root, gg, "connections");
  if (gg) store.set("rv_guild", gg.id);
  const d = await api("GET", "/api/connections" + (gg ? `?guild=${gg.id}` : ""));
  const reload = () => connectionsView(gid);
  if (usable.length > 1 || (usable.length && !gg)) root.querySelector(".page-h").append(h("select", { style: null, "aria-label": "Server", onchange: e => { location.hash = `#/connections/${e.target.value}`; } },
    usable.map(x => h("option", { value: x.id, selected: gg && x.id === gg.id }, x.name))));
  if (gg) root.append(h("p", { class: "muted" }, "Active account in ", h("strong", {}, gg.name), ": ", d.activeId ? h("strong", {}, "@" + (d.accounts.find(a => a.id === d.activeId)?.username || "?")) : "none selected", ". Each server remembers its own choice."),
    ...(d.ambiguous ? [h("div", { class: "alert" }, "You have several accounts. Choose which one RoVerify should use in this server.")] : []));
  else root.append(h("p", { class: "muted" }, "Link your accounts here. Open a server to choose which one it uses."));

  const cards = d.accounts.map(a => {
    const isActive = gg && a.id === d.activeId;
    return h("div", { class: "card acct" }, a.headshot ? h("img", { src: a.headshot, alt: "" }) : h("div", { class: "ph" }, a.username.slice(0, 1).toUpperCase()),
      h("div", {}, h("strong", {}, "@" + a.username), h("div", { class: "muted small" }, "ID " + a.id + " · verified " + fmt(a.verifiedAt)), isActive ? h("span", { class: "badge" }, d.selected ? "Active here" : "Used here (only account)") : null),
      h("div", { class: "acts" },
        gg && !(isActive && d.selected) ? h("button", { class: "btn s p", onclick: e => run(e.target, async () => { const r = await api("POST", `/api/guilds/${gg.id}/active`, { robloxUserId: a.id });
          toast(r.sync ? `Switched to @${r.account}. Roles updated (+${r.sync.added.length} / −${r.sync.removed.length}).` : `Switched to @${r.account}.${r.syncError ? " " + r.syncError : ""}`, !r.sync && !!r.syncError); reload(); }) }, "Use in this server") : null,
        h("button", { class: "btn s d", onclick: e => { if (confirm(`Remove @${a.username}? Roles it granted stay until the next sync.`)) run(e.target, async () => { await api("DELETE", `/api/connections/${a.id}`); toast("Account removed."); reload(); }); } }, "Remove")));
  });
  root.append(h("div", { class: "stack" }, cards.length ? cards : h("div", { class: "card muted" }, "No Roblox accounts linked yet.")));
  if (gg && d.accounts.length) root.append(h("p", {}), h("button", { class: "btn", onclick: e => run(e.target, async () => { const r = await api("POST", `/api/guilds/${gg.id}/sync/me`); document.getElementById("syncout").replaceChildren(resultPanel(r)); }) }, "Sync my roles in this server"), h("div", { id: "syncout" }));

  const add = h("div", { class: "card stack" }, h("h2", {}, "Add a Roblox account"));
  if (d.pending) {
    add.append(h("p", { class: "muted" }, `Put this code anywhere in the About/description of @${d.pending.username} on Roblox, save, then verify. Expires ${fmt(d.pending.expiresAt)}.`), h("div", { class: "code" }, d.pending.code),
      h("div", { class: "row" }, h("button", { class: "btn p", onclick: e => run(e.target, async () => { const r = await api("POST", "/api/connections/verify/confirm", {}); toast(`Linked @${r.account.name}.`); reload(); }) }, "I added it, verify"),
        h("button", { class: "btn", onclick: () => { try { navigator.clipboard.writeText(d.pending.code); toast("Code copied."); } catch { toast("Copy it manually.", true); } } }, "Copy code")), h("p", { class: "muted small" }, "Verification only reads your public profile description. RoVerify never asks for your password or cookie."));
  } else {
    const u = h("input", { type: "text", placeholder: "Roblox username", maxlength: "32", autocomplete: "off" });
    add.append(h("div", { class: "row" }, h("div", { class: "field", style: null }, u), h("button", { class: "btn p", onclick: e => run(e.target, async () => { await api("POST", "/api/connections/verify/start", { username: u.value.trim() }); reload(); }) }, "Start verification")),
      h("p", { class: "muted small" }, "Existing links are kept. You can link up to 10 accounts; each Roblox account can belong to only one Discord user."));
  }
  add.append(h("p", { class: "muted small" }, "By adding an account you agree to the ", ext("Terms of Use", "/terms"), " and acknowledge the ", ext("Privacy Policy", "/privacy"), "."));
  root.append(h("p", {}), add);
}

// ---- Router ------------------------------------------------------------------------
async function route() {
  if (!S.me) {
    try {
      const res = await fetch("/api/me", { credentials: "same-origin" });
      if (res.ok) { const d = await res.json(); S.me = d.user; S.csrf = d.csrf; S.appId = d.appId; }
    } catch { /* offline */ }
    if (!S.me) return loginView();
  }
  const parts = location.hash.replace(/^#\/?/, "").split("/").filter(Boolean);
  try {
    if (parts[0] === "g" && /^\d+$/.test(parts[1] || "")) {
      await loadGuilds();
      const g = findGuild(parts[1]);
      if (!g) { location.hash = "#/"; return; }
      store.set("rv_guild", g.id);
      const tab = parts[2] || "overview";
      if (!g.canManage && tab !== "connections") { location.hash = `#/connections/${g.id}`; return; }
      const views = { overview: overviewView, binds: bindsView, members: membersView, sync: syncView, settings: settingsView };
      return await (views[tab] || overviewView)(g);
    }
    if (parts[0] === "connections") return await connectionsView(parts[1]);
    return await serversView();
  } catch (e) {
    shell(h("div", { class: "alert bad" }, e.message), null, "servers");
  }
}
window.addEventListener("hashchange", route);
route();
})();
