// Cloudflare Pages Function: validate Telegram Mini App initData.
// Configure TELEGRAM_BOT_TOKEN as a secret in the Pages project environment.
const encoder = new TextEncoder();
function toHex(buffer) {
  return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function hmac(keyBytes, message) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
}
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
export async function onRequestPost({ request, env }) {
  const origin = request.headers.get("Origin");
  const url = new URL(request.url);
  if (origin && origin !== url.origin) return Response.json({ error: "Origin not allowed" }, { status: 403 });
  if (!env.TELEGRAM_BOT_TOKEN) return Response.json({ error: "Telegram verification is not configured" }, { status: 503 });
  let body;
  try { body = await request.json(); } catch { return Response.json({ error: "Invalid JSON" }, { status: 400 }); }
  if (typeof body?.initData !== "string" || body.initData.length > 10000) {
    return Response.json({ error: "Missing or invalid initData" }, { status: 400 });
  }
  const params = new URLSearchParams(body.initData);
  const receivedHash = params.get("hash");
  if (!receivedHash || !/^[a-f0-9]{64}$/i.test(receivedHash)) return Response.json({ error: "Invalid Telegram signature" }, { status: 401 });
  const pairs = [...params.entries()].filter(([key]) => key !== "hash").sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const dataCheckString = pairs.map(([key, value]) => key + "=" + value).join("\n");
  const secretKey = await hmac(encoder.encode("WebAppData"), env.TELEGRAM_BOT_TOKEN);
  const expectedHash = toHex(await hmac(secretKey, dataCheckString));
  if (!safeEqual(expectedHash, receivedHash.toLowerCase())) return Response.json({ error: "Telegram signature check failed" }, { status: 401 });
  const authDate = Number(params.get("auth_date"));
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(authDate) || authDate > now + 60 || now - authDate > 86400) {
    return Response.json({ error: "Telegram session expired. Reopen the Mini App." }, { status: 401 });
  }
  let user;
  try { user = JSON.parse(params.get("user") || "null"); } catch { user = null; }
  if (!user || !Number.isSafeInteger(user.id)) return Response.json({ error: "Telegram user data is missing" }, { status: 400 });
  return Response.json({
    ok: true,
    auth_date: authDate,
    user: {
      id: user.id,
      first_name: typeof user.first_name === "string" ? user.first_name.slice(0, 128) : "",
      last_name: typeof user.last_name === "string" ? user.last_name.slice(0, 128) : "",
      username: typeof user.username === "string" ? user.username.slice(0, 64) : null,
      photo_url: typeof user.photo_url === "string" ? user.photo_url : null
    }
  }, { headers: { "Cache-Control": "no-store" } });
}
