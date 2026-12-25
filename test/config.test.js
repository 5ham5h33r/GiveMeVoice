import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanHostname, loadConfig } from "../lib/config.js";

const complete = {
  OPENAI_API_KEY: "key",
  TWILIO_ACCOUNT_SID: "AC0",
  TWILIO_AUTH_TOKEN: "token",
  TWILIO_FROM_NUMBER: "+13105550100",
  PUBLIC_HOSTNAME: "https://example.ngrok.app/",
};

test("a complete .env has no problems", () => {
  const config = loadConfig(complete);
  assert.deepEqual(config.problems, []);
  assert.equal(config.publicUrl, "https://example.ngrok.app");
});

test("missing settings are named", () => {
  const { TWILIO_AUTH_TOKEN, ...rest } = complete;
  assert.match(loadConfig(rest).problems[0], /TWILIO_AUTH_TOKEN/);
});

test("a model OpenAI has shut down is caught before anyone is called", () => {
  const config = loadConfig({ ...complete, OPENAI_REALTIME_MODEL: "gpt-4o-realtime-preview-2024-12-17" });
  assert.match(config.problems[0], /shut down in May 2026/);
});

test("limits stay within a sensible range", () => {
  assert.equal(loadConfig({ MAX_CALL_MINUTES: "9999" }).maxCallMinutes, 60);
  assert.equal(loadConfig({ MAX_CALL_MINUTES: "nonsense" }).maxCallMinutes, 10);
});

test("hostnames are accepted in any common form", () => {
  for (const value of ["host.app", "https://host.app", "wss://host.app/path"]) assert.equal(cleanHostname(value), "host.app");
  assert.equal(cleanHostname(""), null);
});
