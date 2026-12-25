import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { afterEach, describe, mock, test } from "node:test";
import { bridgeCall } from "../lib/callBridge.js";

class FakeSocket extends EventEmitter {
  readyState = 1;
  sent = [];
  send(data) {
    this.sent.push(JSON.parse(data));
  }
  receive(message) {
    this.emit("message", JSON.stringify(message));
  }
  close() {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    this.emit("close");
  }
  types() {
    return this.sent.map((m) => m.type ?? m.event);
  }
}

const quiet = { error() {} };
const audio = (ms) => Buffer.alloc(ms * 8).toString("base64");
const message = { type: "message" };
const openPhones = [];

function startCall({ token = "good", maxCallMs = 600_000 } = {}) {
  const phone = new FakeSocket();
  openPhones.push(phone);
  const model = new FakeSocket();
  const session = { sessionId: "s1" };
  const calls = [];
  const record = (name) => (_session, ...rest) => calls.push([name, ...rest]);
  bridgeCall({
    twilioWs: phone,
    claimSession: (id, given) => (id === "s1" && given === "good" ? session : null),
    describeCall: () => ({ instructions: "Be kind.", openingLine: "Hello.", languageName: "English", voice: "alloy", transcribeModel: "t" }),
    connectModel: () => model,
    maxCallMs,
    actions: {
      onTurn: record("turn"),
      onProblem: record("problem"),
      startRecording: record("record"),
      hangUp: record("hangUp"),
      onFinished: record("finished"),
    },
    log: quiet,
  });
  phone.receive({ event: "start", start: { streamSid: "MZ1", customParameters: { sessionId: "s1", token } } });
  const did = (name) => calls.filter(([n]) => n === name);
  const say = (itemId, ms) => model.receive({ type: "response.output_audio.delta", item_id: itemId, content_index: 0, delta: audio(ms) });
  const hear = () => {
    const last = phone.sent.filter((m) => m.event === "mark").at(-1);
    phone.receive({ event: "mark", mark: last.mark });
  };
  const connect = () => {
    model.emit("open");
    model.receive({ type: "session.updated" });
  };
  const greet = () => {
    connect();
    say("greeting", 1000);
    model.receive({ type: "response.done", response: { status: "completed", output: [message] } });
    hear();
  };
  return { phone, model, calls, did, say, hear, connect, greet };
}

describe("a phone call", () => {
  afterEach(() => {
    openPhones.splice(0).forEach((phone) => phone.close());
    mock.timers.reset();
  });

  test("is refused without the right token", () => {
    const { phone, model } = startCall({ token: "wrong" });
    assert.equal(phone.readyState, 3);
    assert.deepEqual(model.sent, []);
  });

  test("greets first, and listens for interruptions only after the greeting is heard", () => {
    const { model, connect, say, hear, did } = startCall();
    connect();
    assert.deepEqual(model.types(), ["session.update", "response.create"]);
    assert.equal(model.sent[0].session.audio.input.turn_detection.interrupt_response, false);

    say("greeting", 1000);
    model.receive({ type: "input_audio_buffer.speech_started" });
    model.receive({ type: "response.done", response: { status: "completed", output: [message] } });
    assert.equal(did("record").length, 0, "nothing is recorded before the notice has been heard");

    hear();
    assert.equal(did("record").length, 1);
    assert.equal(model.sent.at(-1).session.audio.input.turn_detection.interrupt_response, true);
  });

  test("answers someone who spoke over the greeting", () => {
    const { model, connect, say, hear } = startCall();
    connect();
    say("greeting", 1000);
    model.receive({ type: "input_audio_buffer.speech_stopped" });
    model.receive({ type: "response.done", response: { status: "completed", output: [message] } });
    hear();
    assert.deepEqual(model.types().slice(-2), ["session.update", "response.create"]);
  });

  test("stops talking when interrupted and tells the AI what was heard", () => {
    const { phone, model, greet, say, hear } = startCall();
    greet();
    say("reply", 400);
    hear();
    say("reply", 900);
    model.receive({ type: "input_audio_buffer.speech_started" });
    assert.equal(phone.sent.at(-1).event, "clear");
    assert.deepEqual(model.sent.at(-1), { type: "conversation.item.truncate", item_id: "reply", content_index: 0, audio_end_ms: 400 });

    say("reply", 100);
    assert.equal(phone.sent.at(-1).event, "clear", "late audio from the interrupted reply isn't played");
  });

  test("a keypad tone doesn't count as an interruption", () => {
    const { phone, model, greet, say } = startCall();
    greet();
    say("reply", 400);
    phone.receive({ event: "dtmf", dtmf: { digit: "1" } });
    model.receive({ type: "input_audio_buffer.speech_started" });
    assert.equal(phone.sent.some((m) => m.event === "clear"), false);
  });

  const askToHangUp = (model) =>
    model.receive({
      type: "response.done",
      response: { status: "completed", output: [message, { type: "function_call", name: "end_call", call_id: "c1", arguments: "{}" }] },
    });

  test("hangs up only after the goodbye has been heard", () => {
    const { phone, model, greet, say, hear, did } = startCall();
    greet();
    say("goodbye", 800);
    askToHangUp(model);
    assert.equal(did("hangUp").length, 0);
    hear();
    assert.equal(did("hangUp").length, 1);
    assert.equal(phone.readyState, 3);
  });

  test("stays on the line if they speak over the goodbye", () => {
    const { model, greet, say, did } = startCall();
    greet();
    say("goodbye", 800);
    askToHangUp(model);
    model.receive({ type: "input_audio_buffer.speech_started" });
    assert.equal(did("hangUp").length, 0);
    assert.equal(model.sent.some((m) => m.item?.type === "function_call_output" && m.item.call_id === "c1"), true);
  });

  test("ends, rather than going silent, if the AI disconnects", () => {
    const { model, greet, did } = startCall();
    greet();
    model.close();
    assert.match(did("problem")[0][1], /disconnected/);
    assert.equal(did("hangUp").length, 1);
    assert.equal(did("finished").length, 1);
  });

  test("ends if the AI rejects the settings", () => {
    const { model, did } = startCall();
    model.emit("open");
    model.receive({ type: "error", error: { message: "bad" } });
    assert.equal(did("hangUp").length, 1);
  });

  test("carries on after a small error mid-call", () => {
    const { model, greet, did } = startCall();
    greet();
    model.receive({ type: "error", error: { message: "nothing to truncate" } });
    assert.equal(did("hangUp").length, 0);
  });

  test("warns the AI near the time limit, then hangs up", () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const { model, greet, did } = startCall({ maxCallMs: 600_000 });
    greet();
    mock.timers.tick(540_000);
    assert.match(model.sent.at(-1).item.content[0].text, /One minute is left/);
    assert.equal(did("hangUp").length, 0);
    mock.timers.tick(60_000);
    assert.equal(did("hangUp").length, 1);
  });

  test("keeps each side's words, and finishes once", () => {
    const { phone, model, greet, did } = startCall();
    greet();
    model.receive({ type: "response.output_audio_transcript.done", transcript: " Hello there. " });
    model.receive({ type: "conversation.item.input_audio_transcription.completed", transcript: "Hi." });
    model.receive({ type: "conversation.item.input_audio_transcription.completed", transcript: "  " });
    phone.receive({ event: "stop" });
    phone.close();
    assert.deepEqual(did("turn"), [["turn", "agent", "Hello there."], ["turn", "counterparty", "Hi."]]);
    assert.equal(did("finished").length, 1);
  });
});
