import { verifyDiscordRequest } from "./lib/signature.js";
import { handleInteraction } from "./lib/commands.js";
import { handleRegister } from "./lib/register.js";
import { login, callback, logout } from "./web/auth.js";
import { handleApi } from "./web/api.js";

const MAX_BODY_BYTES = 100_000;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;

    // Dashboard (static files in /public are served by Workers Assets before this code runs).
    if (pathname.startsWith("/api/")) return handleApi(request, env, ctx, url);
    if (pathname === "/auth/login" && request.method === "GET") return login(request, env);
    if (pathname === "/auth/callback" && request.method === "GET") return callback(request, env, ctx);
    if (pathname === "/auth/logout" && request.method === "POST") {
      return request.headers.get("origin") === (env.PUBLIC_URL || url.origin).replace(/\/+$/, "") ? logout(request, env) : new Response("Bad origin", { status: 403 });
    }

    if (pathname === "/admin/register-commands") return handleRegister(request, env);

    if (request.method === "GET" && (pathname === "/" || pathname === "/health")) {
      return Response.json({ ok: true, service: "roverify", runtime: "cloudflare-workers" });
    }
    if (request.method !== "POST" || pathname !== "/interactions") return new Response("Not Found", { status: 404 });

    const rawBody = await request.text();
    if (rawBody.length > MAX_BODY_BYTES) return new Response("Payload too large", { status: 413 });
    // Signature is verified before the body is parsed or acted on.
    if (!(await verifyDiscordRequest(request, rawBody, env.DISCORD_PUBLIC_KEY))) {
      return new Response("Invalid request signature", { status: 401 });
    }
    let interaction;
    try { interaction = JSON.parse(rawBody); } catch { return new Response("Invalid JSON", { status: 400 }); }

    if (interaction.type === 1) return Response.json({ type: 1 }); // PING

    try {
      return Response.json(await handleInteraction(interaction, env, ctx, (env.PUBLIC_URL || url.origin).replace(/\/+$/, "")));
    } catch (error) {
      console.error("[interaction]", error);
      return Response.json({ type: 4, data: { content: "RoVerify encountered an error. Please try again later.", flags: 64 } });
    }
  }
};
