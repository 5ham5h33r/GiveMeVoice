// Decides who may use the app.
//
// A tunnel such as ngrok puts the whole server on the internet, not just the Twilio webhooks. So:
//   - without APP_PASSWORD, the pages and API work only in a browser on this computer;
//   - with APP_PASSWORD, they work from anywhere after signing in.
// Twilio's own requests are checked by signature instead (see requireTwilio).

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import twilio from "twilio";

const COOKIE = "gmv_session";
const SESSION_MS = 12 * 60 * 60 * 1000;
const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Compares two secrets without leaking, through timing, how much of a guess was right. */
export function sameSecret(a, b) {
  const digest = (value) => createHash("sha256").update(String(value ?? "")).digest();
  return timingSafeEqual(digest(a), digest(b));
}

/** True only for a browser on this computer. Tunnels and proxies add forwarding headers. */
export function isLocalRequest({ headers }) {
  if (headers["x-forwarded-for"] || headers["x-forwarded-host"] || headers.forwarded) return false;
  return LOCAL_HOSTS.has((headers.host || "").replace(/:\d+$/, "").toLowerCase());
}

/** Browsers send Origin with anything another website could trigger. It must be our own. */
export function isSameOrigin({ headers }) {
  if (!headers.origin) return true;
  try {
    return new URL(headers.origin).host === headers.host;
  } catch {
    return false;
  }
}

function readCookie(header = "", name) {
  for (const part of header.split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return null;
}

export function createAccess({ password = "", now = Date.now } = {}) {
  const signedIn = new Map(); // cookie token -> expiry
  let failures = []; // times of recent wrong passwords

  function isAllowed(req) {
    if (!isSameOrigin(req)) return false;
    if (!password) return isLocalRequest(req);
    const token = readCookie(req.headers.cookie, COOKIE);
    const expires = signedIn.get(token);
    if (expires > now()) return true;
    signedIn.delete(token);
    return false;
  }

  function requireAccess(req, res, next) {
    if (isAllowed(req)) return next();
    if (!password) {
      return res
        .status(403)
        .json({ error: "This page works only on the computer running the server. Set APP_PASSWORD to use it elsewhere." });
    }
    if (req.method === "GET" && req.accepts(["json", "html"]) === "html") return res.redirect("/login");
    return res.status(401).json({ error: "Please sign in again." });
  }

  function signIn(req, res) {
    failures = failures.filter((time) => time > now() - FAILURE_WINDOW_MS);
    if (!password || !isSameOrigin(req)) return res.sendStatus(403);
    if (failures.length >= MAX_FAILURES) return res.redirect(303, "/login?problem=wait");
    if (!sameSecret(req.body?.password, password)) {
      failures.push(now());
      return res.redirect(303, "/login?problem=password");
    }
    for (const [token, expires] of signedIn) if (expires <= now()) signedIn.delete(token);
    const token = randomBytes(32).toString("hex");
    signedIn.set(token, now() + SESSION_MS);
    res.cookie(COOKIE, token, {
      httpOnly: true,
      sameSite: "strict",
      secure: req.get("x-forwarded-proto") === "https",
      maxAge: SESSION_MS,
    });
    return res.redirect(303, "/");
  }

  return { isAllowed, requireAccess, signIn };
}

/** Lets a request through only if Twilio signed it with this account's auth token. */
export function requireTwilio({ authToken, publicUrl }) {
  return (req, res, next) => {
    const signature = req.get("x-twilio-signature") ?? "";
    const valid =
      authToken && publicUrl && twilio.validateRequest(authToken, signature, publicUrl + req.originalUrl, req.body ?? {});
    return valid ? next() : res.sendStatus(403);
  };
}
