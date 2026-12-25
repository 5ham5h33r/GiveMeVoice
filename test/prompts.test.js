import assert from "node:assert/strict";
import { test } from "node:test";
import { buildPrompt, scenarios } from "../prompts.js";

const context = { userName: "Priya Sharma", address: "123 W 27th St", objective: "Repair the heater", callLanguageName: "English", languageName: "English" };

for (const id of Object.keys(scenarios)) {
  test(`${id}: the greeting says it's automated, who it's for and that the call is recorded`, () => {
    const { openingLine } = buildPrompt(id, { ...context, recorded: true });
    assert.match(openingLine, /an automated assistant/);
    assert.match(openingLine, /on behalf of Priya Sharma/);
    assert.match(openingLine, /being recorded and transcribed/);
  });

  test(`${id}: it doesn't claim to record when recording is off`, () => {
    const { openingLine, instructions } = buildPrompt(id, { ...context, recorded: false });
    assert.match(openingLine, /being transcribed/);
    assert.doesNotMatch(openingLine + instructions, /record(ed|ing) (and|the call|this call)/);
  });
}
