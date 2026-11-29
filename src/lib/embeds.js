const COLORS = { brand: 0x4da3ff, success: 0x57f287, warn: 0xfee75c, error: 0xed4245 };
const cut = (value, max) => { const text = String(value ?? ""); return text.length > max ? text.slice(0, max - 1) + "…" : text; };

// Builds a Discord message payload containing one embed. Limits follow Discord's embed rules.
export function makeEmbed(base, { title, description, color = "brand", fields = [], thumbnail, url, footer } = {}) {
  const embed = { color: COLORS[color] ?? COLORS.brand, footer: { text: cut(footer ? `RoVerify · ${footer}` : "RoVerify", 2048) } };
  if (base) embed.footer.icon_url = `${base}/logo.png`;
  if (title) embed.title = cut(title, 256);
  if (url) embed.url = url;
  if (thumbnail) embed.thumbnail = { url: thumbnail };
  // Discord rejects embeds over 6000 characters in total, so later fields are dropped before that happens.
  let used = (embed.title?.length || 0) + embed.footer.text.length;
  const list = [];
  for (const f of fields) {
    if (!f || !String(f.value ?? "").trim() || list.length >= 25) continue;
    const item = { name: cut(f.name, 256), value: cut(f.value, 1024), inline: !!f.inline };
    if (used + item.name.length + item.value.length > 5400) break;
    used += item.name.length + item.value.length;
    list.push(item);
  }
  if (list.length) embed.fields = list;
  if (description) embed.description = cut(description, Math.max(200, Math.min(4000, 5800 - used)));
  return { embeds: [embed] };
}

export const errorEmbed = (base, message) => makeEmbed(base, { title: "⚠️ Couldn't do that", description: message, color: "error" });
