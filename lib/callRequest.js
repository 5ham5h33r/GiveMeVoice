// Checks and tidies what the browser sends before it reaches Twilio or the AI's instructions.

const LIMITS = {
  userName: 120,
  counterpartyName: 160,
  objective: 1000,
  facts: 4000,
  userCallbackNumber: 40,
  address: 300,
  issue: 1000,
  duration: 200,
  priorNotice: 500,
  amountOwed: 100,
  hardship: 500,
  vulnerable: 300,
  accountNumber: 100,
  studentName: 120,
  studentDOB: 40,
};

/** Returns the number the way Twilio needs it (+13105551234), or null if it isn't one. */
export function toE164(input) {
  const text = String(input ?? "").trim();
  if (!/^\+?[\d\s().-]+$/.test(text)) return null;
  const digits = text.replace(/\D/g, "");
  if (text.startsWith("+")) return /^[1-9]\d{7,14}$/.test(digits) ? `+${digits}` : null;
  if (/^[2-9]\d{9}$/.test(digits)) return `+1${digits}`; // a US number without its country code
  if (/^1[2-9]\d{9}$/.test(digits)) return `+${digits}`;
  return null;
}

/** Keeps only the fields the prompts use, as text of a sensible length. */
export function cleanContext(input) {
  const context = {};
  for (const [field, limit] of Object.entries(LIMITS)) {
    if (typeof input?.[field] === "string") context[field] = input[field].trim().slice(0, limit);
  }
  return context;
}
