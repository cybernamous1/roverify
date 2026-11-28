import { COMMANDS } from "./command-defs.js";

const MIN_TOKEN_LENGTH = 32;
const SECURITY_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "x-robots-tag": "noindex"
};
const json = (body, status = 200) => Response.json(body, { status, headers: SECURITY_HEADERS });
const notFound = () => new Response("Not Found", { status: 404, headers: SECURITY_HEADERS });

// Static page; contains no secrets. The token is typed into it and sent in an Authorization header (never a URL).
const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>RoVerify command registration</title>
<style>body{font:16px system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem}input,button{font:inherit;padding:.5rem;width:100%;box-sizing:border-box;margin:.25rem 0}pre{white-space:pre-wrap}</style></head>
<body><h1>Register slash commands</h1>
<p>Enter the <code>REGISTER_TOKEN</code> Worker secret. This replaces RoVerify's global command set (safe to repeat; no duplicates).</p>
<input id="t" type="password" autocomplete="off" placeholder="REGISTER_TOKEN"><button id="b">Register commands</button><pre id="o"></pre>
<script>
document.getElementById("b").onclick=async()=>{const o=document.getElementById("o");o.textContent="Working…";
try{const r=await fetch(location.pathname,{method:"POST",headers:{Authorization:"Bearer "+document.getElementById("t").value.trim()}});
const d=await r.json();o.textContent=d.ok?"Registered "+d.registered+" commands: "+d.names.join(", ")+"\\n\\nNow delete the REGISTER_TOKEN secret to disable this page.":"Failed: "+d.error}catch{o.textContent="Request failed."}};
</script></body></html>`;

async function safeEqual(a, b) {
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([a, b].map(async value => new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(value)))));
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// Disabled (404) unless a REGISTER_TOKEN secret of 32+ characters exists. Delete the secret to turn it off again.
export async function handleRegister(request, env) {
  const token = env.REGISTER_TOKEN;
  if (!token || token.length < MIN_TOKEN_LENGTH) return notFound();

  if (request.method === "GET") {
    return new Response(PAGE, { headers: { ...SECURITY_HEADERS, "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'" } });
  }
  if (request.method !== "POST") return notFound();

  const supplied = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!(await safeEqual(supplied, token))) return json({ ok: false, error: "Unauthorized." }, 401);
  if (!env.DISCORD_APPLICATION_ID || !env.DISCORD_BOT_TOKEN) {
    return json({ ok: false, error: "DISCORD_APPLICATION_ID and DISCORD_BOT_TOKEN secrets are not set on this Worker." }, 500);
  }

  let response;
  try {
    // Bulk overwrite of global commands: idempotent, never creates duplicates.
    response = await fetch(`https://discord.com/api/v10/applications/${encodeURIComponent(env.DISCORD_APPLICATION_ID)}/commands`, {
      method: "PUT",
      headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify(COMMANDS),
      signal: AbortSignal.timeout(10000)
    });
  } catch {
    return json({ ok: false, error: "Could not reach Discord. Try again." }, 502);
  }
  const data = await response.json().catch(() => null);
  if (!response.ok || !Array.isArray(data)) {
    console.error("[register] Discord rejected registration:", response.status, JSON.stringify(data)?.slice(0, 500));
    return json({ ok: false, error: `Discord rejected the registration (HTTP ${response.status}). Check DISCORD_APPLICATION_ID and DISCORD_BOT_TOKEN.` }, 502);
  }
  return json({ ok: true, registered: data.length, names: data.map(command => command.name) });
}
