// Telegram authentication for Cloudflare Pages.
// Secrets: TELEGRAM_BOT_TOKEN, SUPABASE_SERVICE_ROLE_KEY.
// SUPABASE_URL and SUPABASE_ANON_KEY may be configured as environment variables.
const encoder = new TextEncoder();
const DEFAULT_SUPABASE_URL = "https://jtkuhrytrikgkqephjah.supabase.co";
const DEFAULT_SUPABASE_ANON_KEY = "sb_publishable_QoWJI1f7iAEH4ZWl0nX6qA_qHGe5dit";

function hex(bytes) {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function hmac(keyBytes, message) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
}
async function sha256(value) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}
function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function json(data, status = 200) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
}
function getConfig(env) {
  return {
    url: (env.SUPABASE_URL || DEFAULT_SUPABASE_URL).replace(/\/$/, ""),
    anon: env.SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_KEY
  };
}
async function adminRequest(path, env, options = {}) {
  const { url } = getConfig(env);
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!key) throw new Error("Supabase server secret is not configured");
  const response = await fetch(url + "/auth/v1/admin/" + path, {
    ...options,
    headers: { apikey: key, Authorization: "Bearer " + key, "Content-Type": "application/json", ...(options.headers || {}) }
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.msg || data.message || data.error_description || data.error || "Supabase Auth request failed");
    error.status = response.status;
    throw error;
  }
  return data;
}
async function findUserByTelegramId(telegramId, env) {
  for (let page = 1; page <= 50; page++) {
    const data = await adminRequest("users?page=" + page + "&per_page=100", env);
    const users = data.users || [];
    const found = users.find((item) => String(item.app_metadata?.telegram_id || item.user_metadata?.telegram_id || "") === telegramId);
    if (found) return found;
    if (users.length < 100) break;
  }
  return null;
}
async function findUserByEmail(email, env) {
  for (let page = 1; page <= 50; page++) {
    const data = await adminRequest("users?page=" + page + "&per_page=100", env);
    const users = data.users || [];
    const found = users.find((item) => item.email?.toLowerCase() === email.toLowerCase());
    if (found) return found;
    if (users.length < 100) break;
  }
  return null;
}
async function verifyMiniApp(initData, botToken) {
  const params = new URLSearchParams(initData);
  if (params.getAll("hash").length !== 1 || params.getAll("auth_date").length !== 1 || params.getAll("user").length !== 1) {
    throw new Error("Telegram data contains duplicate or missing fields");
  }
  const receivedHash = params.get("hash");
  if (!/^[a-f0-9]{64}$/i.test(receivedHash || "")) throw new Error("Invalid Telegram signature");
  const pairs = [...params.entries()].filter(([key]) => key !== "hash").sort(([a], [b]) => a.localeCompare(b));
  const checkString = pairs.map(([key, value]) => key + "=" + value).join("\n");
  const secret = await hmac(encoder.encode("WebAppData"), botToken);
  const expected = hex(await hmac(secret, checkString));
  if (!safeEqual(expected, receivedHash.toLowerCase())) throw new Error("Telegram signature check failed");
  const authDate = Number(params.get("auth_date"));
  validateAuthDate(authDate);
  let user;
  try { user = JSON.parse(params.get("user")); } catch { user = null; }
  validateTelegramUser(user);
  return { user, authDate };
}
async function verifyLoginWidget(payload, botToken) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("Missing Telegram login data");
  const entries = Object.entries(payload).filter(([key, value]) => key !== "hash" && value !== undefined && value !== null);
  if (entries.length !== Object.keys(payload).filter((key) => key !== "hash").length) throw new Error("Invalid Telegram login data");
  if (typeof payload.hash !== "string" || !/^[a-f0-9]{64}$/i.test(payload.hash)) throw new Error("Invalid Telegram signature");
  const checkString = entries.sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => key + "=" + String(value)).join("\n");
  const secret = await sha256(botToken);
  const expected = hex(await hmac(secret, checkString));
  if (!safeEqual(expected, payload.hash.toLowerCase())) throw new Error("Telegram signature check failed");
  const authDate = Number(payload.auth_date);
  validateAuthDate(authDate);
  const user = { id: Number(payload.id), first_name: payload.first_name, last_name: payload.last_name, username: payload.username, photo_url: payload.photo_url };
  validateTelegramUser(user);
  return { user, authDate };
}
function validateAuthDate(authDate) {
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(authDate) || authDate > now + 60 || now - authDate > 600) throw new Error("Telegram session expired. Reopen the Mini App and try again.");
}
function validateTelegramUser(user) {
  if (!user || !Number.isSafeInteger(user.id) || user.id <= 0) throw new Error("Telegram user data is missing");
}
async function getAuthenticatedUser(accessToken, env) {
  if (typeof accessToken !== "string" || accessToken.length < 20 || accessToken.length > 4096) throw new Error("Please sign in to your existing L&A Watch account first");
  const { url, anon } = getConfig(env);
  const response = await fetch(url + "/auth/v1/user", { headers: { apikey: anon, Authorization: "Bearer " + accessToken } });
  if (!response.ok) throw new Error("Your L&A Watch session is invalid or expired. Sign in again.");
  const user = await response.json();
  if (!user?.id || !user?.email) throw new Error("Could not verify the current L&A Watch account");
  return user;
}
async function createOrFindTelegramAccount(telegramUser, env) {
  const telegramId = String(telegramUser.id);
  let user = await findUserByTelegramId(telegramId, env);
  const email = "telegram-" + telegramId + "@telegram.lawatch.app";
  if (!user) user = await findUserByEmail(email, env);
  const displayName = [telegramUser.first_name, telegramUser.last_name].filter((v) => typeof v === "string").join(" ").trim().slice(0, 40) || "tg" + telegramId;
  if (!user) {
    const temporaryPassword = hex(crypto.getRandomValues(new Uint8Array(32))) + "aA1!";
    try {
      user = await adminRequest("users", env, {
        method: "POST",
        body: JSON.stringify({
          email, password: temporaryPassword, email_confirm: true,
          user_metadata: { username: "tg" + telegramId, display_name: displayName, telegram_id: telegramId, avatar_url: typeof telegramUser.photo_url === "string" ? telegramUser.photo_url : null },
          app_metadata: { provider: "telegram", providers: ["telegram"], telegram_id: telegramId }
        })
      });
    } catch (error) {
      if (error.status === 422 || error.status === 409) user = await findUserByEmail(email, env);
      if (!user) throw error;
    }
  } else if (String(user.app_metadata?.telegram_id || "") !== telegramId) {
    const appMetadata = { ...(user.app_metadata || {}), provider: "telegram", telegram_id: telegramId };
    user = await adminRequest("users/" + user.id, env, { method: "PUT", body: JSON.stringify({ app_metadata: appMetadata }) });
  }
  return user;
}
async function issueMagicLink(user, env) {
  if (!user?.email) throw new Error("This Telegram identity is not linked to an email-based L&A Watch account");
  const link = await adminRequest("generate_link", env, { method: "POST", body: JSON.stringify({ type: "magiclink", email: user.email }) });
  const tokenHash = link.properties?.hashed_token || link.hashed_token;
  if (!tokenHash) throw new Error("Supabase did not return a sign-in token");
  return tokenHash;
}
export async function onRequestPost({ request, env }) {
  const url = new URL(request.url);
  const origin = request.headers.get("Origin");
  if (origin && origin !== url.origin) return json({ error: "Origin not allowed" }, 403);
  if (!env.TELEGRAM_BOT_TOKEN || !env.SUPABASE_SERVICE_ROLE_KEY) return json({ error: "Telegram sign-in is not configured yet" }, 503);
  let body;
  try { body = await request.json(); } catch { return json({ error: "Invalid JSON" }, 400); }
  try {
    let verified;
    if (typeof body?.initData === "string" && body.initData.length <= 10000) verified = await verifyMiniApp(body.initData, env.TELEGRAM_BOT_TOKEN);
    else if (body?.telegramUser && typeof body.telegramUser === "object") verified = await verifyLoginWidget(body.telegramUser, env.TELEGRAM_BOT_TOKEN);
    else return json({ error: "Missing or invalid Telegram data" }, 400);

    const telegramId = String(verified.user.id);
    let user;
    if (body.action === "link") {
      const currentUser = await getAuthenticatedUser(body.accessToken, env);
      const alreadyLinked = await findUserByTelegramId(telegramId, env);
      if (alreadyLinked && alreadyLinked.id !== currentUser.id) return json({ error: "Этот Telegram уже привязан к другому аккаунту L&A Watch." }, 409);
      const appMetadata = { ...(currentUser.app_metadata || {}), telegram_id: telegramId };
      user = await adminRequest("users/" + currentUser.id, env, { method: "PUT", body: JSON.stringify({ app_metadata: appMetadata }) });
    } else {
      user = await findUserByTelegramId(telegramId, env);
      if (!user) user = await createOrFindTelegramAccount(verified.user, env);
    }
    if (!user?.id) throw new Error("Could not locate the L&A Watch account for this Telegram identity");
    const tokenHash = await issueMagicLink(user, env);
    return json({
      ok: true, auth_date: verified.authDate, token_hash: tokenHash, token_type: "magiclink",
      linked: body.action === "link",
      user: {
        id: telegramId,
        first_name: typeof verified.user.first_name === "string" ? verified.user.first_name.slice(0, 128) : "",
        last_name: typeof verified.user.last_name === "string" ? verified.user.last_name.slice(0, 128) : "",
        username: typeof verified.user.username === "string" ? verified.user.username.slice(0, 64) : null
      }
    });
  } catch (error) {
    const status = error.status && error.status >= 400 && error.status < 500 ? error.status : 401;
    return json({ error: error.message || "Telegram authentication failed" }, status);
  }
}
