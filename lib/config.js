// Reads and checks every setting in one place, so the rest of the app never touches process.env.

const DEFAULTS = {
  realtimeModel: "gpt-realtime-2.1",
  textModel: "gpt-6-luna",
  transcribeModel: "gpt-transcribe",
  openaiBaseUrl: "https://api.openai.com/v1",
};

// OpenAI shut these down in May 2026. Old .env files may still name one.
const RETIRED_REALTIME_MODEL = /^gpt-4o(-mini)?-realtime-preview/;

function wholeNumber(value, fallback, min, max) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** Accepts "https://host/", "host" or "" and returns the bare host, or null. */
export function cleanHostname(value) {
  const host = (value || "").trim().replace(/^[a-z]+:\/\//i, "").replace(/\/.*$/, "");
  return host || null;
}

export function loadConfig(env = process.env) {
  const publicHost = cleanHostname(env.PUBLIC_HOSTNAME);
  const config = {
    port: wholeNumber(env.PORT, 5050, 1, 65535),
    host: env.HOST || "127.0.0.1",
    appPassword: env.APP_PASSWORD || "",

    openaiApiKey: env.OPENAI_API_KEY || "",
    openaiBaseUrl: (env.OPENAI_BASE_URL || DEFAULTS.openaiBaseUrl).replace(/\/$/, ""),
    realtimeModel: env.OPENAI_REALTIME_MODEL || DEFAULTS.realtimeModel,
    textModel: env.OPENAI_TEXT_MODEL || DEFAULTS.textModel,
    transcribeModel: env.OPENAI_TRANSCRIBE_MODEL || DEFAULTS.transcribeModel,

    twilioAccountSid: env.TWILIO_ACCOUNT_SID || "",
    twilioAuthToken: env.TWILIO_AUTH_TOKEN || "",
    twilioFromNumber: env.TWILIO_FROM_NUMBER || "",
    publicHost,
    publicUrl: publicHost ? `https://${publicHost}` : null,

    recordCalls: (env.RECORD_CALLS || "true").toLowerCase() !== "false",
    maxCallMinutes: wholeNumber(env.MAX_CALL_MINUTES, 10, 1, 60),
    maxConcurrentCalls: wholeNumber(env.MAX_CONCURRENT_CALLS, 2, 1, 50),

    inboundScenario: env.INBOUND_SCENARIO || "inbound",
    inboundUserName: env.INBOUND_USER_NAME || "the account holder",
    inboundLanguage: env.INBOUND_LANGUAGE || "en",
  };
  return Object.freeze({ ...config, problems: findProblems(config) });
}

/** Everything that stops a real call from working, in words the person can act on. */
function findProblems(c) {
  const problems = [];
  const required = {
    OPENAI_API_KEY: c.openaiApiKey,
    TWILIO_ACCOUNT_SID: c.twilioAccountSid,
    TWILIO_AUTH_TOKEN: c.twilioAuthToken,
    TWILIO_FROM_NUMBER: c.twilioFromNumber,
    PUBLIC_HOSTNAME: c.publicHost,
  };
  const missing = Object.keys(required).filter((name) => !required[name]);
  if (missing.length) problems.push(`Missing from .env: ${missing.join(", ")}.`);
  if (RETIRED_REALTIME_MODEL.test(c.realtimeModel)) {
    problems.push(
      `OPENAI_REALTIME_MODEL is set to ${c.realtimeModel}, which OpenAI shut down in May 2026. ` +
        `Use ${DEFAULTS.realtimeModel}, or remove the line.`
    );
  }
  return problems;
}
