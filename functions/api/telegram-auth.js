// Validate Telegram Mini App initData and create a Supabase session.
// Required Cloudflare Pages secrets:
// TELEGRAM_BOT_TOKEN, SUPABASE_SERVICE_ROLE_KEY
// SUPABASE_URL and SUPABASE_ANON_KEY may be set as regular environment variables.
const encoder = new TextEncoder();
const SUPABASE_URL = "https://jtkuhrytrikgkqephjah.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable_QoWJI1f7iAEH4ZWl0nX6qA_qHGe5dit";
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
function json(data, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}
async function adminRequest(path, env, options = {}) {
  const base = (env.SUPABASE_URL || SUPABASE_URL).replace(/\/$/, "");
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) throw new Error("Supabase server secret is not configured");
  const response = await fetch(base + "/auth/v1/admin/" + path, {
    ...options,
    headers: {
      apikey: key,
      Authorization: "Bearer " + key,
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.msg || data.message || data.error_description || data.error || "Supabase Auth request failed");
    error.status = response.status;
    throw error;
  }
  return data;
}
async function findTelegramUser(email, env) {
  for (let page = 1; page <= 20; page++) {
    const data = await adminRequest("users?page=" + page + "&per_page=100", env);
    const users = data.users || [];
    const found = users.find((item) => item.email?.toLowerCase() === email);
    if (found) return found;
    if (users.length < 100) break;
  }
  return null;
}
export async function onRequestPost({ request, env }) {
  const url = new URL(request.url);
  const origin = request.headers.get("Origin");
  if (origin && origin !== url.origin) return json({ error: "Origin not allowed" }, 403);
  if (!env.TELEGRAM_BOT_TOKEN || !env.SUPABASE_SERVICE_ROLE_KEY) {
    return json({ error: "Telegram sign-in is not configured yet" }, 503);
  }
  let body;
  try { body = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
  if (typeof body?.initData !== "string" || body.initData.length > 10000) {
    return json({ error: "Missing or invalid Telegram data" }, 400);
  }
  const params = new URLSearchParams(body.initData);
  const receivedHash = params.get("hash");
  if (!receivedHash || !/^[a-f0-9]{64}$/i.test(receivedHash)) return json({ error: "Invalid Telegram signature" }, 401);
  const pairs = [...params.entries()].filter(([key]) => key !== "hash").sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const dataCheckString = pairs.map(([key, value]) => key + "=" + value).join("\n");
  const secretKey = await hmac(encoder.encode("WebAppData"), env.TELEGRAM_BOT_TOKEN);
  const expectedHash = toHex(await hmac(secretKey, dataCheckString));
  if (!safeEqual(expectedHash, receivedHash.toLowerCase())) return json({ error: "Telegram signature check failed" }, 401);
  const authDate = Number(params.get("auth_date"));
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(authDate) || authDate > now + 60 || now - authDate > 600) {
    return json({ error: "Telegram session expired. Reopen the Mini App." }, 401);
  }
  let telegramUser;
  try { telegramUser = JSON.parse(params.get("user") || "null"); } catch { telegramUser = null; }
  if (!telegramUser || !Number.isSafeInteger(telegramUser.id) || telegramUser.id <= 0) {
    return json({ error: "Telegram user data is missing" }, 400);
  }

  const telegramId = String(telegramUser.id);
  const email = "telegram-" + telegramId + "@telegram.lawatch.app";
  const username = "tg" + telegramId;
  const displayName = [telegramUser.first_name, telegramUser.last_name].filter((v) => typeof v === "string").join(" ").trim().slice(0, 40) || username;
  let user = await findTelegramUser(email, env);

  if (!user) {
    const randomBytes = crypto.getRandomValues(new Uint8Array(32));
    const temporaryPassword = toHex(randomBytes) + "aA1!";
    try {
      user = await adminRequest("users", env, {
        method: "POST",
        body: JSON.stringify({
          email,
          password: temporaryPassword,
          email_confirm: true,
          user_metadata: {
            username,
            display_name: displayName,
            telegram_id: telegramId,
            avatar_url: typeof telegramUser.photo_url === "string" ? telegramUser.photo_url : null
          },
          app_metadata: { provider: "telegram", providers: ["telegram"], telegram_id: telegramId }
        })
      });
    } catch (error) {
      // Handle a concurrent first login by finding the account created by the other request.
      if (error.status === 422 || error.status === 409) user = await findTelegramUser(email, env);
      if (!user) throw error;
    }
  }
  if (!user?.id) return json({ error: "Could not create or locate your L&A Watch account" }, 500);

  const link = await adminRequest("generate_link", env, {
    method: "POST",
    body: JSON.stringify({ type: "magiclink", email })
  });
  const hashedToken = link.properties?.hashed_token || link.hashed_token;
  if (!hashedToken) return json({ error: "Supabase did not return a sign-in token" }, 502);
  return json({
    ok: true,
    auth_date: authDate,
    token_hash: hashedToken,
    token_type: "magiclink",
    user: {
      id: telegramId,
      first_name: typeof telegramUser.first_name === "string" ? telegramUser.first_name.slice(0, 128) : "",
      last_name: typeof telegramUser.last_name === "string" ? telegramUser.last_name.slice(0, 128) : "",
      username: typeof telegramUser.username === "string" ? telegramUser.username.slice(0, 64) : null
    }
  });
}
