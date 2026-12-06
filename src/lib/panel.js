import { makeEmbed } from "./embeds.js";
import { UserError } from "./util.js";

// Verification panel: a public message with Verify / Sync / Unlink buttons. Pure builders only (no Discord or DB calls).
// Nothing is stored: the panel's title, text, colour and buttons live in the posted message itself.
export const PANEL_PREFIX = "pnl:";

const COLORS = { blue: "brand", green: "success", yellow: "warn", red: "error" };
const EXTRA = ["sync", "unlink"]; // Verify is always present
const DEFAULTS = {
  title: "Verify your Roblox account",
  description: "Link your Roblox account to get your roles in this server.\n\n1. Press **Verify** and enter your Roblox username.\n2. Add the code to your Roblox profile description, then press **Confirm**.\n3. Press **Sync** to get your roles.",
  color: "blue",
  buttons: "sync, unlink"
};
const colorNumber = name => makeEmbed(null, { color: COLORS[name] }).embeds[0].color;
const clean = value => String(value ?? "").trim();

export const parsePanelFields = values => {
  const color = (clean(values.color) || DEFAULTS.color).toLowerCase();
  if (!COLORS[color]) throw new UserError(`Color must be one of: ${Object.keys(COLORS).join(", ")}.`);
  const tokens = (clean(values.buttons) || DEFAULTS.buttons).toLowerCase().split(/[\s,]+/).filter(Boolean);
  const wanted = new Set();
  for (const token of tokens) {
    if (token === "all") EXTRA.forEach(b => wanted.add(b));
    else if (EXTRA.includes(token)) wanted.add(token);
    else if (token !== "none" && token !== "verify") throw new UserError("Extra buttons must be: sync, unlink, all or none. Verify is always shown.");
  }
  return { title: (clean(values.title) || DEFAULTS.title).slice(0, 100), description: (clean(values.description) || DEFAULTS.description).slice(0, 1500),
    color, buttons: EXTRA.filter(b => wanted.has(b)) };
};

export function panelPayload(base, fields) {
  const button = (style, label, id, emoji) => ({ type: 2, style, label, custom_id: `${PANEL_PREFIX}${id}`, emoji: { name: emoji } });
  const row = [button(1, "Verify", "verify", "🔐"),
    ...(fields.buttons.includes("sync") ? [button(3, "Sync", "sync", "🔄")] : []),
    ...(fields.buttons.includes("unlink") ? [button(2, "Unlink", "unlink", "🔓")] : [])];
  return { ...makeEmbed(base, { title: fields.title, description: fields.description, color: COLORS[fields.color] }),
    components: [{ type: 1, components: row }], allowed_mentions: { parse: [] } };
}

// Reads an existing panel message back into form values, so "Edit panel" opens pre-filled.
const panelIds = message => new Set((message?.components || []).flatMap(r => r.components || []).map(c => c.custom_id));
export const isPanelMessage = (message, appId) => message?.author?.id === appId && panelIds(message).has(`${PANEL_PREFIX}verify`);
export function fieldsFromMessage(message) {
  const embed = message?.embeds?.[0] || {};
  const ids = panelIds(message), extras = EXTRA.filter(b => ids.has(`${PANEL_PREFIX}${b}`));
  return { title: embed.title || "", description: embed.description || "", color: Object.keys(COLORS).find(c => colorNumber(c) === embed.color) || "blue",
    buttons: extras.length ? extras.join(", ") : "none" };
}

export const panelDefaults = () => ({ ...DEFAULTS });

const input = (id, label, style, max, value) => ({ type: 1, components: [{ type: 4, custom_id: id, label, style, required: false, max_length: max, ...(value ? { value: String(value).slice(0, max) } : {}) }] });
export const panelModal = (customId, title, d) => ({ custom_id: customId, title, components: [
  input("title", "Title", 1, 100, d.title),
  input("description", "Description", 2, 1500, d.description),
  input("color", "Color (blue, green, yellow, red)", 1, 10, d.color),
  input("buttons", "Extra buttons (sync, unlink, all, none)", 1, 30, d.buttons)
] });

export const usernameModal = () => ({ custom_id: `${PANEL_PREFIX}m:verify`, title: "Verify your Roblox account", components: [
  { type: 1, components: [{ type: 4, custom_id: "username", label: "Roblox username", style: 1, required: true, min_length: 3, max_length: 32 }] }
] });

export const modalValues = interaction => Object.fromEntries((interaction.data?.components || [])
  .flatMap(row => row.components || []).map(c => [c.custom_id, c.value]));

export const confirmRow = () => [{ type: 1, components: [{ type: 2, style: 3, label: "Confirm", custom_id: `${PANEL_PREFIX}confirm`, emoji: { name: "✅" } }] }];

// One explicit button per linked account, so nothing is removed by a single stray click on the panel.
export function unlinkPrompt(base, accounts) {
  const buttons = accounts.map(a => ({ type: 2, style: 4, label: `Unlink @${a.username}`.slice(0, 80), custom_id: `${PANEL_PREFIX}ul:${a.id}` }));
  const rows = [];
  for (let i = 0; i < buttons.length; i += 5) rows.push({ type: 1, components: buttons.slice(i, i + 5) });
  rows.push({ type: 1, components: [{ type: 2, style: 2, label: "Cancel", custom_id: `${PANEL_PREFIX}ulx` }] });
  return { ...makeEmbed(base, { title: "🔓 Unlink a Roblox account", color: "warn", description: "Choose the account to unlink. Roles you already have stay until your next sync." }), components: rows };
}
