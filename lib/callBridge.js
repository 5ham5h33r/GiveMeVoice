// Connects one phone call (Twilio) to one AI conversation (OpenAI Realtime).
//
// Everything it needs is passed in, so tests can run a whole call with fake sockets.

import { PlaybackTracker } from "./playback.js";
import * as realtime from "./realtime.js";

const OPEN = 1; // WebSocket.OPEN
const START_TIMEOUT_MS = 10_000;
const SETUP_TIMEOUT_MS = 10_000;
const GOODBYE_TIMEOUT_MS = 15_000;
const WRAP_UP_MS = 60_000;
// A keypad tone can sound like speech. Ignore interruptions for a moment after one, or it would
// cut the agent off.
const IGNORE_SPEECH_AFTER_KEYPRESS_MS = 1800;

/**
 * @param {object} options
 * @param {WebSocket} options.twilioWs
 * @param {(sessionId: string, token: string) => object | null} options.claimSession
 *   Returns the waiting call, or null if the id or one-time token is wrong.
 * @param {(session: object) => { instructions, openingLine, languageName, voice, transcribeModel }} options.describeCall
 * @param {() => WebSocket} options.connectModel
 * @param {number} options.maxCallMs
 * @param {object} options.actions
 *   onTurn(session, role, text), onProblem(session, message), startRecording(session),
 *   hangUp(session), onFinished(session, stats)
 */
export function bridgeCall({ twilioWs, claimSession, describeCall, connectModel, maxCallMs, actions, log = console }) {
  const playback = new PlaybackTracker();
  const timers = new Set();
  const interruptedItems = new Set();
  const stats = { replyDelaysMs: [], inputTokens: 0, cachedTokens: 0, outputTokens: 0 };

  let session = null;
  let call = null;
  let model = null;
  let streamSid = null;
  let finished = false;
  let modelReady = false;

  let greeting = "waiting"; // waiting -> speaking -> generated -> heard
  let spokeOverGreeting = false;
  let endCallId = null; // set once the agent has asked to hang up
  let lastKeypressAt = -Infinity;
  let theyStoppedAt = null;
  let agentText = "";

  const after = (ms, action) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      action();
    }, ms);
    timers.add(timer);
  };
  const send = (ws, message) => {
    if (ws?.readyState === OPEN) ws.send(JSON.stringify(message));
  };

  after(START_TIMEOUT_MS, () => {
    if (!session) finish();
  });

  // --- Phone side -------------------------------------------------------------------------------

  twilioWs.on("message", (raw) => {
    const event = parse(raw);
    switch (event?.event) {
      case "start":
        return start(event.start);
      case "media":
        if (modelReady) send(model, realtime.appendAudio(event.media.payload));
        return;
      case "mark":
        playback.heard(event.mark?.name ?? "");
        return onPlaybackProgress();
      case "dtmf":
        lastKeypressAt = Date.now();
        return;
      case "stop":
        return finish();
    }
  });
  twilioWs.on("close", finish);
  twilioWs.on("error", (error) => log.error("Phone connection error:", error.message));

  function start(details = {}) {
    if (session) return;
    const { sessionId, token } = details.customParameters ?? {};
    session = claimSession(sessionId, token);
    if (!session) {
      log.error("Refused a phone stream: unknown call, or its token was already used.");
      return finish();
    }
    streamSid = details.streamSid;
    call = describeCall(session);

    model = connectModel();
    model.on("open", () => send(model, realtime.setUpSession(call)));
    model.on("message", (raw) => onModelEvent(parse(raw)));
    model.on("error", (error) => log.error("AI connection error:", error.message));
    model.on("close", () => {
      if (!finished) fail("The AI service disconnected, so the call was ended.");
    });

    after(SETUP_TIMEOUT_MS, () => {
      if (!modelReady) fail("The AI service didn't respond in time, so the call was ended.");
    });
    if (maxCallMs > WRAP_UP_MS * 2) {
      after(maxCallMs - WRAP_UP_MS, () =>
        send(model, realtime.note("One minute is left. Confirm the next step, say goodbye and end the call."))
      );
    }
    after(maxCallMs, () => fail("The call reached its time limit."));
  }

  // --- AI side ----------------------------------------------------------------------------------

  function onModelEvent(event) {
    switch (event?.type) {
      case "session.updated":
        return greet();
      case "response.output_audio.delta":
        return playToPhone(event);
      case "response.output_audio_transcript.delta":
        agentText += event.delta ?? "";
        return;
      case "response.output_audio_transcript.done":
        agentText = event.transcript ?? agentText;
        return flushAgentText();
      case "conversation.item.input_audio_transcription.completed":
        return addTurn("counterparty", event.transcript);
      case "input_audio_buffer.speech_started":
        return onInterruption();
      case "input_audio_buffer.speech_stopped":
        return onTheyStopped();
      case "response.done":
        return onReplyDone(event.response ?? {});
      case "error":
        log.error("AI service error:", event.error?.message ?? JSON.stringify(event));
        // Before the call is set up there is nothing to fall back on. Later errors are usually
        // about one message, so the call carries on.
        if (!modelReady) fail("The AI service rejected the call settings, so the call was ended.");
    }
  }

  function greet() {
    if (modelReady) return;
    modelReady = true;
    greeting = "speaking";
    send(model, realtime.greeting(call.openingLine, call.languageName));
  }

  function playToPhone({ item_id: itemId, content_index: contentIndex = 0, delta }) {
    if (!delta || interruptedItems.has(itemId)) return;
    if (theyStoppedAt !== null) {
      stats.replyDelaysMs.push(Date.now() - theyStoppedAt);
      theyStoppedAt = null;
    }
    send(twilioWs, { event: "media", streamSid, media: { payload: delta } });
    send(twilioWs, { event: "mark", streamSid, mark: { name: playback.sent(itemId, contentIndex, delta) } });
  }

  function onTheyStopped() {
    if (greeting === "heard") theyStoppedAt = Date.now();
    else if (playback.isPlaying) spokeOverGreeting = true;
  }

  function onInterruption() {
    // The greeting says who is calling and that the call is recorded, so it always finishes.
    if (greeting !== "heard") return;
    if (Date.now() - lastKeypressAt < IGNORE_SPEECH_AFTER_KEYPRESS_MS) return;
    theyStoppedAt = null;
    if (endCallId) {
      // They spoke over the goodbye, so stay on the line and let the agent answer.
      send(model, realtime.toolResult(endCallId, { ended: false, reason: "They started speaking again." }));
      endCallId = null;
    }
    if (!playback.isPlaying) return;
    send(twilioWs, { event: "clear", streamSid });
    for (const item of playback.interrupt()) {
      interruptedItems.add(item.itemId);
      send(model, realtime.truncate(item));
    }
  }

  function onReplyDone(response) {
    flushAgentText();
    const { input_tokens = 0, output_tokens = 0, input_token_details = {} } = response.usage ?? {};
    stats.inputTokens += input_tokens;
    stats.outputTokens += output_tokens;
    stats.cachedTokens += input_token_details.cached_tokens ?? 0;

    if (response.status === "failed") {
      log.error("The AI couldn't reply:", response.status_details?.error?.message ?? "no reason given");
    }
    if (greeting === "speaking") {
      const spoken = response.status === "completed" && response.output?.some((o) => o.type === "message");
      if (!spoken) return fail("The AI service couldn't start the conversation, so the call was ended.");
      greeting = "generated";
    }

    const endCall =
      response.status === "completed" &&
      response.output?.find((o) => o.type === "function_call" && o.name === realtime.END_CALL);
    if (endCall) {
      endCallId = endCall.call_id;
      after(GOODBYE_TIMEOUT_MS, () => {
        if (endCallId === endCall.call_id) hangUp();
      });
    }
    onPlaybackProgress();
  }

  function onPlaybackProgress() {
    if (finished || playback.isPlaying) return;
    if (greeting === "generated") {
      // Recording starts only now, once they have been told about it.
      greeting = "heard";
      actions.startRecording(session);
      send(model, realtime.allowInterruptions(call));
      if (spokeOverGreeting) send(model, realtime.reply()); // nobody has answered them yet
    }
    if (endCallId) hangUp();
  }

  // --- Shared -----------------------------------------------------------------------------------

  function flushAgentText() {
    addTurn("agent", agentText);
    agentText = "";
  }

  function addTurn(role, text) {
    const said = text?.trim();
    if (said) actions.onTurn(session, role, said);
  }

  function fail(message) {
    if (finished) return;
    log.error(`[${session.sessionId}] ${message}`);
    actions.onProblem(session, message);
    hangUp();
  }

  function hangUp() {
    if (finished) return;
    actions.hangUp(session);
    finish();
  }

  function finish() {
    if (finished) return;
    finished = true;
    timers.forEach(clearTimeout);
    timers.clear();
    model?.close();
    twilioWs.close();
    if (session) {
      flushAgentText();
      actions.onFinished(session, stats);
    }
  }
}

function parse(raw) {
  try {
    return JSON.parse(raw.toString());
  } catch {
    return null;
  }
}
