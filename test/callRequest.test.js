import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanContext, toE164 } from "../lib/callRequest.js";

test("phone numbers are put in the form Twilio needs", () => {
  assert.equal(toE164("+1 (310) 555-1234"), "+13105551234");
  assert.equal(toE164("310-555-1234"), "+13105551234");
  assert.equal(toE164("+44 20 7946 0958"), "+442079460958");
});

test("things that aren't phone numbers are refused", () => {
  for (const value of ["", "911", "555-1234", "sip:me@example.com", "+0123456789", null]) assert.equal(toE164(value), null);
});

test("only known fields are kept, trimmed to length", () => {
  const context = cleanContext({ userName: "  Priya ", objective: "x".repeat(5000), recorded: false, voice: 7 });
  assert.deepEqual(Object.keys(context), ["userName", "objective"]);
  assert.equal(context.userName, "Priya");
  assert.equal(context.objective.length, 1000);
});
