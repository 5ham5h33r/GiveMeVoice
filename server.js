// GiveMeVoice server.
// Bridges: Twilio Media Streams <-> OpenAI Realtime API <-> Browser (UI + transcript)

import "dotenv/config";
import express from "express";
import { WebSocketServer, WebSocket } from "ws";
import twilio from "twilio";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { buildPrompt, scenarios } from "./prompts.js";
import { runMockCall } from "./mockCall.js";
import { createAccess, requireTwilio, sameSecret } from "./lib/access.js";
import { bridgeCall } from "./lib/callBridge.js";
import { cleanContext, toE164 } from "./lib/callRequest.js";
import { loadConfig } from "./lib/config.js";
import { connectRealtime, SILENCE_MS } from "./lib/realtime.js";

const config = loadConfig();
const access = createAccess({ password: config.appPassword });

let twilioClient = null;
function getTwilioClient() {
  twilioClient ??= twilio(config.twilioAccountSid, config.twilioAuthToken);
  return twilioClient;
}

// ---------------------------------------------------------------------------
// Inbound assistant config — persisted to ./inbound-config.json so the app
// remembers the user's name/persona across restarts.
// ---------------------------------------------------------------------------
const INBOUND_CONFIG_PATH = path.resolve("./inbound-config.json");
const DEFAULT_INBOUND_CONFIG = {
  scenarioId: config.inboundScenario,
  userName: config.inboundUserName,
  language: config.inboundLanguage,
  voice: "alloy",
  persona: "",
};
let inboundConfig = { ...DEFAULT_INBOUND_CONFIG };
try {
  if (fs.existsSync(INBOUND_CONFIG_PATH)) {
    const raw = JSON.parse(fs.readFileSync(INBOUND_CONFIG_PATH, "utf8"));
    inboundConfig = { ...DEFAULT_INBOUND_CONFIG, ...raw };
    console.log("Loaded inbound config:", INBOUND_CONFIG_PATH);
  }
} catch (e) {
  console.error("Failed to read inbound-config.json:", e.message);
}
function saveInboundConfig() {
  try {
    fs.writeFileSync(INBOUND_CONFIG_PATH, JSON.stringify(inboundConfig, null, 2));
  } catch (e) {
    console.error("Failed to write inbound-config.json:", e.message);
  }
}

const app = express();
app.disable("x-powered-by");
app.use((_req, res, next) => {
  res.set({ "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "same-origin" });
  next();
});

// --- Open to everyone: signing in, and the stylesheet that page needs ---
const formBody = express.urlencoded({ extended: false, limit: "20kb" });
app.get("/login", (_req, res) => res.sendFile("login.html", { root: "views" }));
app.post("/login", formBody, access.signIn);
app.get("/style.css", (_req, res) => res.sendFile("style.css", { root: "public" }));

// --- Open to Twilio only: every request must carry its signature ---
const fromTwilio = [formBody, requireTwilio({ authToken: config.twilioAuthToken, publicUrl: config.publicUrl })];
app.post("/incoming-call", fromTwilio, handleIncomingCall);
app.post("/twiml", fromTwilio, handleOutboundAnswered);
app.post("/call-status", fromTwilio, handleCallStatus);

// --- Everything below is for the person using the app ---
app.use(access.requireAccess);
app.use(express.json({ limit: "100kb" }));
app.use(express.static("public"));

app.get("/inbound", (_req, res) => res.sendFile("inbound.html", { root: "public" }));

/**
 * In-memory session registry.
 * sessionId -> { ctx, scenarioId, language, transcript[], uiSockets[], callSid, closed }
 */
const sessions = new Map();

// Ringing time, on top of the longest call we allow.
const RINGING_ALLOWANCE_MS = 2 * 60 * 1000;
const maxCallMs = config.maxCallMinutes * 60 * 1000;

const liveCallCount = () => [...sessions.values()].filter((s) => !s.closed && !s.isMock).length;

function makeSession(payload) {
  const sessionId = randomUUID();
  // Two language settings:
  //  - callLanguage: what the AI agent SPEAKS on the phone.
  //  - viewLanguage: what the user reads (transcript translations + summary).
  // Older callers may pass `language` only — treat as both.
  const known = (code) => (LANGUAGE_NAMES[code] ? code : null);
  const callLanguage = known(payload.callLanguage) || known(payload.language) || "en";
  const viewLanguage = known(payload.viewLanguage) || known(payload.language) || callLanguage;
  const session = {
    sessionId,
    scenarioId: payload.scenarioId,
    callLanguage,
    viewLanguage,
    // Existing summary / per-line translation code reads `session.language` —
    // map it to viewLanguage so the user sees things in their language.
    language: viewLanguage,
    ctx: payload.ctx,
    transcript: [], // [{ role: 'agent'|'counterparty', text, at }]
    uiSockets: new Set(),
    callSid: null,
    closed: false,
    outcome: null,
    startedAt: Date.now(),
    // Proves that a phone stream belongs to this call. Works once.
    streamToken: randomBytes(24).toString("hex"),
  };
  sessions.set(sessionId, session);

  // Twilio's "call ended" message can get lost. Without this, a call could look live forever.
  session.expiry = setTimeout(() => {
    if (session.closed) return;
    markSessionClosed(session);
    broadcastToUI(session, { type: "call-status", status: "completed" });
  }, maxCallMs + RINGING_ALLOWANCE_MS);
  session.expiry.unref();
  return session;
}

function broadcastToUI(session, message) {
  const data = JSON.stringify(message);
  for (const ws of session.uiSockets) {
    if (ws.readyState === WebSocket.OPEN) {
      try { ws.send(data); } catch {}
    }
  }
}

// Mark a session as closed in exactly one place so every teardown path
// (Twilio completed/failed/canceled webhooks, media stream close, user
// hang-up, OpenAI death) records a consistent endedAt timestamp. Safe to
// call repeatedly — only the first call wins.
function markSessionClosed(session) {
  if (!session) return;
  if (!session.closed) session.closed = true;
  if (!session.endedAt) session.endedAt = Date.now();
  clearTimeout(session.expiry);
}

// ---------------------------------------------------------------------------
// REST endpoints
// ---------------------------------------------------------------------------

app.get("/api/inbound-config", (_req, res) => {
  res.json({
    ...inboundConfig,
    webhookUrl: config.publicUrl ? `${config.publicUrl}/incoming-call` : null,
    publicHostConfigured: !!config.publicUrl,
    inboundNumber: config.twilioFromNumber || null,
  });
});

app.post("/api/inbound-config", (req, res) => {
  const b = req.body || {};
  const next = { ...inboundConfig };
  if (typeof b.userName === "string") next.userName = b.userName.trim().slice(0, 120) || DEFAULT_INBOUND_CONFIG.userName;
  if (typeof b.persona === "string") next.persona = b.persona.slice(0, 4000);
  if (LANGUAGE_NAMES[b.language]) next.language = b.language;
  if (/^[a-z]{2,20}$/.test(b.voice)) next.voice = b.voice;
  if (typeof b.scenarioId === "string" && scenarios[b.scenarioId]) next.scenarioId = b.scenarioId;
  inboundConfig = next;
  saveInboundConfig();
  res.json(inboundConfig);
});

/**
 * Lightweight listing of recent sessions so the UI can show inbound calls.
 * Optional query: ?type=inbound|outbound|mock
 */
app.get("/api/sessions", (req, res) => {
  const type = req.query.type;
  const list = [];
  for (const [id, s] of sessions) {
    if (type === "inbound" && !s.isInbound) continue;
    if (type === "mock" && !s.isMock) continue;
    if (type === "outbound" && (s.isInbound || s.isMock)) continue;
    const objective = (s.ctx?.objective || "").trim();
    list.push({
      sessionId: id,
      scenarioId: s.scenarioId,
      language: s.language,
      startedAt: s.startedAt,
      endedAt: s.endedAt || null,
      // Closed calls report their wall-clock duration; live ones expose
      // nothing (the UI ticks its own timer).
      durationMs: s.endedAt ? Math.max(0, s.endedAt - s.startedAt) : null,
      isInbound: !!s.isInbound,
      isMock: !!s.isMock,
      callSid: s.callSid,
      closed: !!s.closed,
      transcriptCount: s.transcript.length,
      callerNumber: s.ctx?.callerNumber || null,
      to: s.to || null,
      counterpartyName: s.ctx?.counterpartyName || null,
      objectivePreview: objective ? objective.split(/[.!?\n]/)[0].trim().slice(0, 90) : null,
      outcome: s.outcome?.outcome || null,
    });
  }
  list.sort((a, b) => b.startedAt - a.startedAt);
  res.json(list.slice(0, 50));
});

app.get("/api/languages", (_req, res) => {
  res.json(
    Object.entries(LANGUAGE_NAMES).map(([code, name]) => ({ code, name }))
  );
});

/**
 * Translate an existing call outcome into an arbitrary supported language.
 * Caches per-session per-language so switching back is instant.
 * Body: { language: "es" }
 * Returns: { language, languageName, summary_native, next_steps_native }
 */
app.post("/api/sessions/:id/translate", async (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ error: "unknown session" });
  if (!s.outcome) return res.status(409).json({ error: "no outcome yet" });
  const lang = String(req.body?.language || "en");
  if (!LANGUAGE_NAMES[lang]) return res.status(400).json({ error: "unsupported language" });
  const langName = LANGUAGE_NAMES[lang];

  s.outcomeTranslations = s.outcomeTranslations || {};

  // Seed the cache with whatever the summary was originally produced in.
  if (s.outcome.language && !s.outcomeTranslations[s.outcome.language]) {
    s.outcomeTranslations[s.outcome.language] = {
      language: s.outcome.language,
      languageName: s.outcome.languageName || LANGUAGE_NAMES[s.outcome.language] || "English",
      summary_native: s.outcome.summary_native || s.outcome.summary_en || "",
      next_steps_native: s.outcome.next_steps_native?.length
        ? s.outcome.next_steps_native
        : (s.outcome.next_steps_en || []),
    };
  }
  // Always have an English copy available.
  if (!s.outcomeTranslations.en) {
    s.outcomeTranslations.en = {
      language: "en",
      languageName: "English",
      summary_native: s.outcome.summary_en || "",
      next_steps_native: s.outcome.next_steps_en || [],
    };
  }

  if (s.outcomeTranslations[lang]) return res.json(s.outcomeTranslations[lang]);

  try {
    const parsed = await gptJson([
      {
        role: "system",
        content:
          `Translate the provided call summary and next-steps into ${langName}. ` +
          `Return strict JSON with keys "summary" (string) and "next_steps" (array of strings) — ` +
          `both written entirely in ${langName}. No prose or markdown fences outside the JSON.`,
      },
      {
        role: "user",
        content:
          `Summary (English):\n${s.outcome.summary_en || ""}\n\n` +
          `Next steps (English):\n` +
          (s.outcome.next_steps_en || []).map((x) => `- ${x}`).join("\n"),
      },
    ]);
    const out = {
      language: lang,
      languageName: langName,
      summary_native: parsed.summary || "",
      next_steps_native: Array.isArray(parsed.next_steps) ? parsed.next_steps : [],
    };
    s.outcomeTranslations[lang] = out;
    res.json(out);
  } catch (e) {
    console.error("translate outcome error:", e.message);
    res.status(500).json({ error: "translate failed" });
  }
});

/**
 * Hang up a live call. For real Twilio calls we ask Twilio to complete the
 * call (the media stream close will then trigger summarization). For mock
 * calls we just mark the session closed; the mock runner will bail out on
 * its next tick. Idempotent — safe to call on already-ended sessions.
 * Returns: { ok: true, status: "ended" | "already_closed" | "no_call_sid" }
 */
app.post("/api/sessions/:id/end", async (req, res) => {
  const s = sessions.get(req.params.id);
  if (!s) return res.status(404).json({ error: "unknown session" });
  if (s.closed) return res.json({ ok: true, status: "already_closed" });

  s.userEnded = true;

  if (s.isMock) {
    markSessionClosed(s);
    broadcastToUI(s, { type: "call-status", status: "completed" });
    return res.json({ ok: true, status: "ended" });
  }

  if (!s.callSid) {
    // Real session but Twilio hasn't reported a CallSid yet. Mark closed so
    // the realtime bridge tears itself down when it next checks.
    markSessionClosed(s);
    broadcastToUI(s, { type: "call-status", status: "completed" });
    return res.json({ ok: true, status: "no_call_sid" });
  }

  try {
    const finalStatus = await endPhoneCall(s.callSid);

    // Twilio WILL eventually POST /call-status with the terminal status, which
    // marks the session closed and kicks off summarization. But that webhook
    // can be delayed or lost (ngrok blip, network hiccup) and when it's late
    // the call history shows the row as LIVE forever. Be defensive: mark
    // closed and broadcast right now. The later webhook is a no-op thanks to
    // markSessionClosed / summarizeSession idempotency.
    markSessionClosed(s);
    broadcastToUI(s, { type: "call-status", status: finalStatus });
    if (finalStatus === "completed" && s.transcript.length) summarizeSession(s);

    res.json({ ok: true, status: "ended" });
  } catch (e) {
    console.error("end call error:", e.message);
    res.status(502).json({ error: "end failed: " + e.message });
  }
});

/**
 * Hangs up a phone call. Twilio rejects "completed" for a call that hasn't been answered yet, and
 * wants "canceled" instead. Returns whichever one worked.
 */
async function endPhoneCall(callSid) {
  const call = getTwilioClient().calls(callSid);
  try {
    await call.update({ status: "completed" });
    return "completed";
  } catch (e) {
    if (!/not.*in[-\s]?progress|cannot.*redirect|21220/i.test(String(e?.message))) throw e;
    await call.update({ status: "canceled" });
    return "canceled";
  }
}

// ---------------------------------------------------------------------------
// Whole-page UI translation. Bulk-translates short UI strings into a chosen
// language and caches them on disk (keeps the OpenAI bill negligible).
// ---------------------------------------------------------------------------
const UI_TRANSLATIONS_PATH = path.resolve("./ui-translations.json");
let uiTranslations = {}; // { [lang]: { [enString]: translated } }
try {
  if (fs.existsSync(UI_TRANSLATIONS_PATH)) {
    uiTranslations = JSON.parse(fs.readFileSync(UI_TRANSLATIONS_PATH, "utf8"));
  }
} catch (e) {
  console.error("Failed to load ui-translations.json:", e.message);
}
function saveUiTranslations() {
  try {
    fs.writeFileSync(UI_TRANSLATIONS_PATH, JSON.stringify(uiTranslations, null, 2));
  } catch (e) {
    console.error("Failed to save ui-translations.json:", e.message);
  }
}

app.post("/api/ui/translate", async (req, res) => {
  const lang = String(req.body?.language || "en");
  const strings = Array.isArray(req.body?.strings)
    ? req.body.strings.filter((s) => typeof s === "string" && s.length > 0 && s.length <= 2000).slice(0, 300)
    : [];
  if (!strings.length) return res.json({ language: lang, translations: {} });

  if (lang === "en") {
    const map = {};
    for (const s of strings) map[s] = s;
    return res.json({ language: "en", translations: map });
  }
  if (!LANGUAGE_NAMES[lang]) {
    return res.status(400).json({ error: "unsupported language" });
  }
  const langName = LANGUAGE_NAMES[lang];
  uiTranslations[lang] = uiTranslations[lang] || {};
  const cached = uiTranslations[lang];

  const missing = strings.filter((s) => !(s in cached));
  if (missing.length === 0) {
    const out = {};
    for (const s of strings) out[s] = cached[s];
    return res.json({ language: lang, translations: out });
  }

  if (!config.openaiApiKey) {
    // No API key — fall back to the source text so the UI still renders.
    const out = {};
    for (const s of strings) out[s] = cached[s] || s;
    return res.json({
      language: lang,
      translations: out,
      warning: "OPENAI_API_KEY missing — UI strings returned as English",
    });
  }

  try {
    const parsed = await gptJson([
      {
        role: "system",
        content:
          `You translate short user-interface strings into ${langName}. ` +
          `Output STRICT JSON only — an object whose KEYS are EXACTLY each input English ` +
          `string, and whose values are concise, natural ${langName} translations suitable ` +
          `for compact UI labels. Preserve punctuation, ellipses (…), bullets (•), ` +
          `emoji, leading symbols, parentheses, and example values like "+1310..." or ` +
          `"e.g. Priya Sharma" (translate the surrounding words but keep the example ` +
          `as-is or localize it sensibly). Do NOT translate brand names ("GiveMeVoice", ` +
          `"Twilio", "OpenAI"). No markdown fences, no commentary.`,
      },
      { role: "user", content: JSON.stringify(missing) },
    ]);
    for (const s of missing) {
      const v = parsed && typeof parsed[s] === "string" ? parsed[s] : null;
      cached[s] = v || s;
    }
    saveUiTranslations();
    const out = {};
    for (const s of strings) out[s] = cached[s];
    res.json({ language: lang, translations: out });
  } catch (e) {
    console.error("ui translate error:", e.message);
    const out = {};
    for (const s of strings) out[s] = cached[s] || s;
    res.json({
      language: lang,
      translations: out,
      warning: "translate call failed; returned source text",
    });
  }
});

app.get("/api/scenarios", (_req, res) => {
  res.json(
    Object.values(scenarios).map((s) => ({
      id: s.id,
      label: s.label,
      defaultLanguage: s.defaultLanguage,
    }))
  );
});

/**
 * Simulated call — no Twilio, no OpenAI. For rehearsals and UI testing with $0 spend.
 */
app.post("/api/call/mock", (req, res) => {
  try {
    const { scenarioId, to, language, callLanguage, viewLanguage } = req.body;
    if (!scenarios[scenarioId]) return res.status(400).json({ error: "Unknown scenario" });
    const session = makeSession({ scenarioId, language, callLanguage, viewLanguage, ctx: cleanContext(req.body.ctx) });
    session.isMock = true;
    session.to = to || null;
    res.json({ sessionId: session.sessionId, mock: true });
    queueMicrotask(() => {
      runMockCall(session).catch((e) => console.error("runMockCall:", e));
    });
  } catch (err) {
    console.error("POST /api/call/mock failed:", err);
    res.status(500).json({ error: String(err.message || err) });
  }
});

app.post("/api/call", async (req, res) => {
  const { scenarioId, language, callLanguage, viewLanguage } = req.body;
  if (!scenarios[scenarioId]) return res.status(400).json({ error: "Unknown scenario" });
  const to = toE164(req.body.to);
  if (!to) return res.status(400).json({ error: "Enter a full phone number, e.g. +13105551234" });
  if (config.problems.length) {
    return res.status(503).json({ error: `Real calls aren't set up. ${config.problems.join(" ")} You can still run a mock call.` });
  }
  if (liveCallCount() >= config.maxConcurrentCalls) {
    return res.status(429).json({ error: "Another call is still going. End it first, then try again." });
  }

  const session = makeSession({ scenarioId, language, callLanguage, viewLanguage, ctx: cleanContext(req.body.ctx) });
  session.to = to;
  try {
    const call = await getTwilioClient().calls.create({
      to,
      from: config.twilioFromNumber,
      url: `${config.publicUrl}/twiml?sessionId=${session.sessionId}`,
      statusCallback: `${config.publicUrl}/call-status?sessionId=${session.sessionId}`,
      statusCallbackEvent: ["initiated", "ringing", "answered", "completed"],
      timeLimit: config.maxCallMinutes * 60, // Twilio enforces this even if our server goes down
    });
    session.callSid = call.sid;
    if (session.closed) await endPhoneCall(call.sid); // they hung up while Twilio was still dialling
    res.json({ sessionId: session.sessionId, callSid: call.sid });
  } catch (err) {
    markSessionClosed(session);
    console.error("Placing the call failed:", err.message);
    res.status(502).json({ error: `Twilio couldn't place the call: ${err.message}` });
  }
});

/**
 * Inbound call webhook. Configure in Twilio Console:
 *   Phone Numbers -> Manage -> Active numbers -> your number ->
 *   Voice Configuration -> "A call comes in" -> Webhook ->
 *   https://<PUBLIC_HOSTNAME>/incoming-call  (HTTP POST)
 */
function handleIncomingCall(req, res) {
  const cfg = inboundConfig;
  if (!config.openaiApiKey || !scenarios[cfg.scenarioId]) {
    console.error("Incoming call refused: OPENAI_API_KEY is missing or the inbound scenario is unknown.");
    return sendTwiml(res, (twiml) => twiml.say("Sorry, this number isn't set up to take calls yet."));
  }
  if (liveCallCount() >= config.maxConcurrentCalls) return sendTwiml(res, (twiml) => twiml.reject({ reason: "busy" }));

  const { From: from = "unknown", To: to = "unknown", CallSid: callSid = null } = req.body;
  const session = makeSession({
    scenarioId: cfg.scenarioId,
    language: cfg.language,
    ctx: {
      userName: cfg.userName,
      persona: cfg.persona,
      voice: cfg.voice,
      callerNumber: from,
      calledNumber: to,
      purpose: "inbound call — take message or help caller",
    },
  });
  session.isInbound = true;
  session.callSid = callSid;
  console.log(`[${session.sessionId}] inbound call (scenario=${cfg.scenarioId})`);
  sendTwiml(res, (twiml) => connectStream(twiml, session));
}

// Twilio asks for this when the person we called picks up.
function handleOutboundAnswered(req, res) {
  const session = sessions.get(req.query.sessionId);
  if (!session || session.closed) return sendTwiml(res, (twiml) => twiml.hangup());
  sendTwiml(res, (twiml) => connectStream(twiml, session));
}

function sendTwiml(res, build) {
  const twiml = new twilio.twiml.VoiceResponse();
  build(twiml);
  res.type("text/xml").send(twiml.toString());
}

function connectStream(twiml, session) {
  const stream = twiml.connect().stream({ url: `wss://${config.publicHost}/media-stream` });
  // Twilio drops anything after "?" in the stream address, so these go in as parameters.
  // https://www.twilio.com/docs/voice/twiml/stream#custom-parameters
  stream.parameter({ name: "sessionId", value: session.sessionId });
  stream.parameter({ name: "token", value: session.streamToken });
}

const ENDED_STATUSES = new Set(["completed", "failed", "no-answer", "busy", "canceled"]);

function handleCallStatus(req, res) {
  res.sendStatus(204);
  const session = sessions.get(req.query.sessionId);
  const status = req.body.CallStatus;
  if (!session || !status) return;
  broadcastToUI(session, { type: "call-status", status });
  if (ENDED_STATUSES.has(status)) markSessionClosed(session);
  if (status === "completed") summarizeSession(session);
}

// ---------------------------------------------------------------------------
// Post-call summary + translation
// ---------------------------------------------------------------------------
const LANGUAGE_NAMES = {
  hi: "Hindi",
  es: "Spanish",
  zh: "Mandarin Chinese",
  en: "English",
  vi: "Vietnamese",
  ar: "Arabic",
  tl: "Tagalog",
};

const TEXT_TIMEOUT_MS = 30_000;

async function gpt(messages, options = {}) {
  if (!config.openaiApiKey) throw new Error("OPENAI_API_KEY is not set");
  const r = await fetch(`${config.openaiBaseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.openaiApiKey}`,
    },
    body: JSON.stringify({ model: config.textModel, messages, ...options }),
    signal: AbortSignal.timeout(TEXT_TIMEOUT_MS),
  });
  if (!r.ok) throw new Error(`OpenAI chat error: ${r.status} ${await r.text()}`);
  const j = await r.json();
  return j.choices[0].message.content;
}

/** The same, for prompts that ask for JSON. */
async function gptJson(messages) {
  return JSON.parse(await gpt(messages, { response_format: { type: "json_object" } }));
}

async function translateLine(text, lang) {
  if (!lang || !text) return text;
  const langName = LANGUAGE_NAMES[lang] || lang;
  try {
    return await gpt([
      {
        role: "system",
        content: `Translate the user's text to ${langName}. Output only the translation, no quotes, no commentary.`,
      },
      { role: "user", content: text },
    ]);
  } catch (e) {
    console.error("translate error:", e.message);
    return null;
  }
}

/** Several events can end a call. Whichever comes first starts the summary, and the rest share it. */
function summarizeSession(session) {
  session.summary ??= writeSummary(session);
  return session.summary;
}

async function writeSummary(session) {
  const transcriptText = session.transcript
    .map((t) => `${t.role === "agent" ? "Agent" : "Other party"}: ${t.text}`)
    .join("\n");
  const lang = session.language || "en";
  const langName = LANGUAGE_NAMES[lang] || "English";
  const direction = session.isInbound ? "answered" : "placed";

  if (!transcriptText.trim()) {
    session.outcome = {
      outcome: "empty",
      summary_en: "(no conversation captured)",
      summary_native: "",
      language: lang,
      languageName: langName,
    };
    broadcastToUI(session, { type: "outcome", outcome: session.outcome });
    return;
  }
  try {
    const parsed = await gptJson([
      {
        role: "system",
        content:
          `You are an assistant that summarizes a phone call the agent ${direction} ` +
          `on behalf of the user. Return a compact JSON object with keys: ` +
          `outcome (one of: commitment, partial, refused, unclear), ` +
          `summary_en (3-5 bullet sentences, plain text, English), ` +
          `summary_native (the SAME summary written in ${langName}; if ${langName} is English, copy summary_en), ` +
          `next_steps_en (array of short strings in English), ` +
          `next_steps_native (same array written in ${langName}), ` +
          `commitments (array of {what, when, who}). ` +
          `The *_native fields MUST be in ${langName} only, never English unless ${langName} is English. ` +
          `No prose outside the JSON, no markdown fences.`,
      },
      {
        role: "user",
        content: `Transcript:\n${transcriptText}`,
      },
    ]);
    session.outcome = { ...parsed, language: lang, languageName: langName };
  } catch (e) {
    console.error("Writing the summary failed:", e.message);
    session.outcome = {
      outcome: "unclear",
      summary_en: "Summary unavailable.",
      summary_native: "",
      language: lang,
      languageName: langName,
    };
  }
  broadcastToUI(session, { type: "outcome", outcome: session.outcome });
}

// ---------------------------------------------------------------------------
// HTTP + WebSocket server
// ---------------------------------------------------------------------------
app.use((err, _req, res, _next) => {
  const status = err.status >= 400 && err.status < 500 ? err.status : 500;
  if (status === 500) console.error("Request failed:", err);
  res.status(status).json({ error: status === 500 ? "Something went wrong on the server." : "That request wasn't valid." });
});

const server = http.createServer(app);
// Messages are small: about 20 ms of phone audio at a time, and nothing at all from the browser.
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

server.on("upgrade", (req, socket, head) => {
  const refuse = (status) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
  if (!URL.canParse(req.url, "http://localhost")) return refuse("400 Bad Request");
  const url = new URL(req.url, "http://localhost");
  const accept = (handle) => wss.handleUpgrade(req, socket, head, handle);

  // Twilio's stream proves itself with the one-time token in its first message.
  if (url.pathname === "/media-stream") return accept(handlePhoneStream);

  if (url.pathname === "/ui" && access.isAllowed(req)) {
    // Optional: the page language the viewer is reading the app in. Used for line-by-line transcript
    // translations so e.g. a Hindi inbound call is shown to an English-reading operator in English.
    return accept((ws) => handleUISocket(ws, url.searchParams.get("sessionId"), url.searchParams.get("lang")));
  }
  refuse("403 Forbidden");
});

// --- UI socket: browser <-> server (live transcript) ---
function handleUISocket(ws, sessionId, viewerLang) {
  ws.on("error", (e) => console.error("Browser connection error:", e.message));
  const session = sessions.get(sessionId);
  if (!session) {
    ws.send(JSON.stringify({ type: "error", message: "Unknown sessionId" }));
    ws.close();
    return;
  }
  session.uiSockets.add(ws);

  const callLang = session.callLanguage || session.language;

  // Inbound calls never had an explicit "view language" picked in a form — the
  // session was born with viewLanguage = callLanguage. Adopt the first viewer's
  // page language so subsequent live turns get translated into something they
  // can actually read. (We only do this while the call is still live, to avoid
  // rewriting history on a past, already-summarized session.)
  if (
    viewerLang &&
    session.isInbound &&
    !session.closed &&
    session.viewLanguage === callLang &&
    viewerLang !== callLang
  ) {
    session.viewLanguage = viewerLang;
    // Keep session.language (used by summarization) aligned with what the
    // operator is actually reading in.
    session.language = viewerLang;
    console.log(
      `[${sessionId}] inbound: adopted viewer lang "${viewerLang}" (call is "${callLang}")`
    );
  }

  // Replay any transcript already accumulated (useful if UI reconnects, or if
  // the user is clicking into a past session from the history list).
  for (const t of session.transcript) {
    ws.send(JSON.stringify({ type: "transcript", ...t }));
  }

  // Replay line-by-line translations for existing turns. Two cases:
  //   LIVE session:   use session.viewLanguage so this socket matches what
  //                   pushTranscript will broadcast for future turns. (For
  //                   inbound we may have just set viewLanguage to viewerLang
  //                   above, so it still honours the viewer.)
  //   CLOSED session: use viewerLang directly so the user can re-read a past
  //                   call in their current page language regardless of
  //                   whatever language it was originally viewed in.
  const replayLang = session.closed
    ? viewerLang
    : session.viewLanguage || viewerLang;
  if (replayLang && replayLang !== callLang && session.transcript.length) {
    for (const t of session.transcript) {
      translateLine(t.text, replayLang)
        .then((translated) => {
          if (
            translated &&
            translated !== t.text &&
            ws.readyState === WebSocket.OPEN
          ) {
            ws.send(
              JSON.stringify({
                type: "transcript-translation",
                at: t.at,
                role: t.role,
                translated,
              })
            );
          }
        })
        .catch(() => {});
    }
  }

  if (session.outcome) {
    ws.send(JSON.stringify({ type: "outcome", outcome: session.outcome }));
  }
  ws.on("close", () => session.uiSockets.delete(ws));
}

// --- Phone audio: Twilio <-> OpenAI Realtime (see lib/callBridge.js) ---
function handlePhoneStream(twilioWs) {
  bridgeCall({
    twilioWs,
    claimSession,
    describeCall,
    connectModel: () => connectRealtime(config),
    maxCallMs,
    actions: {
      onTurn: pushTranscript,
      onProblem: (session, message) => broadcastToUI(session, { type: "error", message }),
      startRecording,
      hangUp: (session) => {
        if (!session.callSid) return;
        endPhoneCall(session.callSid).catch((e) => console.error(`[${session.sessionId}] hang-up failed:`, e.message));
      },
      onFinished: (session, stats) => {
        logCallStats(session, stats);
        markSessionClosed(session);
        broadcastToUI(session, { type: "call-status", status: "completed" });
        summarizeSession(session);
      },
    },
  });
}

/** Hands over a waiting call to the phone stream that knows its token. Each token works once. */
function claimSession(sessionId, token) {
  const session = sessions.get(sessionId);
  if (!session || session.closed || !session.streamToken) return null;
  if (!sameSecret(token, session.streamToken)) return null;
  session.streamToken = null;
  return session;
}

function describeCall(session) {
  const languageName = LANGUAGE_NAMES[session.callLanguage] || "English";
  const { instructions, openingLine, voice } = buildPrompt(session.scenarioId, {
    ...session.ctx,
    callLanguageName: languageName,
    languageName, // the inbound prompt still reads this name
    recorded: config.recordCalls,
  });
  return { instructions, openingLine, languageName, voice, transcribeModel: config.transcribeModel };
}

function startRecording(session) {
  if (!config.recordCalls || !session.callSid) return;
  getTwilioClient()
    .calls(session.callSid)
    .recordings.create()
    .catch((e) => console.error(`[${session.sessionId}] couldn't start recording:`, e.message));
}

/** Real numbers for how quickly the agent replies and what each call uses. */
function logCallStats(session, { replyDelaysMs, inputTokens, cachedTokens, outputTokens }) {
  const seconds = Math.round((Date.now() - session.startedAt) / 1000);
  const sorted = [...replyDelaysMs].sort((a, b) => a - b);
  const typical = sorted.length ? `${sorted[Math.floor(sorted.length / 2)]} ms` : "not measured";
  console.log(
    `[${session.sessionId}] call ended after ${seconds} s (including ringing). ` +
      `Typical reply delay: ${typical}, plus ${SILENCE_MS} ms spent waiting for silence. ` +
      `Tokens: ${inputTokens} in (${cachedTokens} cached), ${outputTokens} out.`
  );
}

function pushTranscript(session, role, text) {
  const entry = { role, text, at: Date.now() };
  session.transcript.push(entry);
  broadcastToUI(session, { type: "transcript", ...entry });

  // Fire-and-forget translation into the user's *view* language. Skip only
  // when the call is already being spoken in the view language (that would be
  // a round-trip OpenAI call that just echoes the text back).
  const view = session.viewLanguage || session.language;
  const call = session.callLanguage || session.language;
  if (view && view !== call) {
    translateLine(text, view).then((translated) => {
      if (translated && translated !== text) {
        broadcastToUI(session, {
          type: "transcript-translation",
          at: entry.at,
          role,
          translated,
        });
      }
    });
  }
}

// Periodically evict long-dead sessions so the in-memory Map doesn't grow
// unbounded on a long-running server. We keep closed sessions around for
// SESSION_RETENTION_MS so the UI can still read the outcome / transcript,
// and live sessions forever (until they actually close).
const SESSION_RETENTION_MS = 24 * 60 * 60 * 1000; // 24h
setInterval(() => {
  const now = Date.now();
  let evicted = 0;
  for (const [id, s] of sessions) {
    if (s.closed && s.endedAt && now - s.endedAt > SESSION_RETENTION_MS) {
      sessions.delete(id);
      evicted++;
    }
  }
  if (evicted) console.log(`session-gc: evicted ${evicted} session(s) older than ${SESSION_RETENTION_MS / 3600000}h`);
}, 60 * 60 * 1000).unref();

server.listen(config.port, config.host, () => {
  console.log(`\nGiveMeVoice: http://localhost:${config.port}`);
  console.log("Mock calls: ready.");
  if (config.problems.length) {
    console.log(`Real calls: off. ${config.problems.join(" ")}`);
  } else {
    console.log(`Real calls: ready, up to ${config.maxCallMinutes} minutes each, ${config.recordCalls ? "recorded after the greeting" : "not recorded"}.`);
    console.log(`Inbound webhook for Twilio: ${config.publicUrl}/incoming-call (HTTP POST)`);
  }
  console.log(config.appPassword ? "Sign-in: required." : "Sign-in: off. The app opens only on this computer.");
});
