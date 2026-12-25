// The messages we send to OpenAI's Realtime API. Kept apart from the call logic because this is
// the part that changes when the API does.

import { WebSocket } from "ws";

export const END_CALL = "end_call";
export const SILENCE_MS = 650; // how long the other person must be quiet before the agent replies

const END_CALL_TOOL = {
  type: "function",
  name: END_CALL,
  description:
    "Hang up. Use this only after you have said goodbye out loud, or when the call can't go any " +
    "further, for example after leaving a short voicemail.",
  parameters: {
    type: "object",
    properties: {
      reason: { type: "string", description: "Why the call is over, in a few words." },
    },
    required: ["reason"],
    additionalProperties: false,
  },
};

export function connectRealtime({ openaiBaseUrl, openaiApiKey, realtimeModel }) {
  const url = `${openaiBaseUrl.replace(/^http/, "ws")}/realtime?model=${encodeURIComponent(realtimeModel)}`;
  return new WebSocket(url, { headers: { Authorization: `Bearer ${openaiApiKey}` } });
}

const PHONE_AUDIO = { type: "audio/pcmu" }; // what phone lines use, so nothing needs converting

/** With `interruptible` off, the agent finishes what it is saying and doesn't reply by itself. */
function audioInput({ transcribeModel, interruptible }) {
  return {
    format: PHONE_AUDIO,
    transcription: { model: transcribeModel },
    turn_detection: {
      type: "server_vad",
      // Slightly less sensitive than the default, so keypad tones and line noise are less likely to
      // count as speech.
      threshold: 0.62,
      silence_duration_ms: SILENCE_MS,
      create_response: interruptible,
      interrupt_response: interruptible,
    },
  };
}

/** The first message of a call. The agent can't be interrupted until the greeting has been heard. */
export function setUpSession({ instructions, voice, transcribeModel }) {
  return {
    type: "session.update",
    session: {
      type: "realtime",
      instructions,
      output_modalities: ["audio"],
      audio: {
        input: audioInput({ transcribeModel, interruptible: false }),
        output: { format: PHONE_AUDIO, voice },
      },
      tools: [END_CALL_TOOL],
      tool_choice: "auto",
    },
  };
}

export const allowInterruptions = ({ transcribeModel }) => ({
  type: "session.update",
  session: { type: "realtime", audio: { input: audioInput({ transcribeModel, interruptible: true }) } },
});

export const reply = () => ({ type: "response.create" });

/**
 * Has the agent speak first. The words are given as instructions for this one reply. Adding them
 * to the conversation instead would make the model think it had already said them.
 */
export function greeting(openingLine, languageName) {
  const how =
    languageName === "English"
      ? "Say exactly this, word for word, and nothing else"
      : `Say this in ${languageName}. Keep every part of it and add nothing else`;
  return {
    type: "response.create",
    response: { instructions: `${how}:\n\n${openingLine}`, tool_choice: "none" },
  };
}

export const appendAudio = (audio) => ({ type: "input_audio_buffer.append", audio });

/** Cuts an interrupted reply down to the part that was heard, so the model knows what was missed. */
export const truncate = ({ itemId, contentIndex, heardMs }) => ({
  type: "conversation.item.truncate",
  item_id: itemId,
  content_index: contentIndex,
  audio_end_ms: heardMs,
});

export const toolResult = (callId, result) => ({
  type: "conversation.item.create",
  item: { type: "function_call_output", call_id: callId, output: JSON.stringify(result) },
});

export const note = (text) => ({
  type: "conversation.item.create",
  item: { type: "message", role: "system", content: [{ type: "input_text", text }] },
});
