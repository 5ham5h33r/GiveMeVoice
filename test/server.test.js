// Runs the real server against stand-ins for Twilio and OpenAI on this machine. No call is placed.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import { after, before, describe, test } from "node:test";
import twilio from "twilio";
import { WebSocket, WebSocketServer } from "ws";

const AUTH_TOKEN = "test-auth-token";
const PUBLIC_HOST = "calls.example.test";
const summary = { outcome: "commitment", summary_en: "Booked.", summary_native: "Booked.", next_steps_en: [], next_steps_native: [], commitments: [] };

const openai = http.createServer((req, res) => {
  textRequests.push(req.url);
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(summary) } }] }));
});
const realtime = new WebSocketServer({ server: openai });
const textRequests = [];
const running = [];

const portOf = (server) => server.address().port;

/** Queues messages from the start, so none is missed between two awaits. */
function inbox(socket) {
  const waiting = [];
  const arrived = [];
  socket.on("message", (raw) => {
    const message = JSON.parse(raw.toString());
    waiting.length ? waiting.shift()(message) : arrived.push(message);
  });
  return () => (arrived.length ? Promise.resolve(arrived.shift()) : new Promise((resolve) => waiting.push(resolve)));
}

async function startServer(settings = {}) {
  const probe = http.createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const port = portOf(probe);
  probe.close();
  const child = spawn(process.execPath, ["server.js"], {
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      OPENAI_API_KEY: "test-key",
      OPENAI_BASE_URL: `http://127.0.0.1:${portOf(openai)}/v1`,
      TWILIO_ACCOUNT_SID: `AC${"0".repeat(32)}`,
      TWILIO_AUTH_TOKEN: AUTH_TOKEN,
      TWILIO_FROM_NUMBER: "+13105550100",
      PUBLIC_HOSTNAME: PUBLIC_HOST,
      RECORD_CALLS: "false",
      DOTENV_CONFIG_PATH: "test/no-such-file.env", // never read the real .env
      ...settings,
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  running.push(child);
  let output = "";
  await new Promise((resolve, reject) => {
    child.once("exit", () => reject(new Error(`server stopped: ${output}`)));
    child.stdout.on("data", (chunk) => {
      output += chunk;
      if (output.includes("Sign-in:")) resolve();
    });
  });
  return { port, url: `http://127.0.0.1:${port}` };
}

function fromTwilio(server, path, body, token = AUTH_TOKEN) {
  const signature = twilio.getExpectedTwilioSignature(token, `https://${PUBLIC_HOST}${path}`, body);
  return fetch(server.url + path, {
    method: "POST",
    headers: { "X-Twilio-Signature": signature, "X-Forwarded-For": "203.0.113.9" },
    body: new URLSearchParams(body),
  });
}

const throughTunnel = { "X-Forwarded-For": "203.0.113.9" };
const incomingCall = { CallStatus: "ringing", From: "+13105550111", To: "+13105550100" };

before(async () => {
  openai.listen(0, "127.0.0.1");
  await once(openai, "listening");
});
after(() => {
  running.forEach((child) => child.kill());
  realtime.clients.forEach((socket) => socket.terminate());
  openai.close();
});

describe("without a password", () => {
  let server;
  before(async () => (server = await startServer()));

  test("the app opens on this computer", async () => {
    assert.equal((await fetch(server.url)).status, 200);
    assert.equal((await fetch(`${server.url}/api/sessions`)).status, 200);
  });

  test("nothing but Twilio's addresses works through a tunnel", async () => {
    for (const path of ["/", "/api/sessions", "/api/inbound-config", "/inbound"]) {
      assert.equal((await fetch(server.url + path, { headers: throughTunnel })).status, 403, path);
    }
  });

  test("another website can't place a call from the user's browser", async () => {
    const response = await fetch(`${server.url}/api/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
      body: JSON.stringify({ scenarioId: "custom", to: "+13105550111" }),
    });
    assert.equal(response.status, 403);
  });

  test("the live transcript is closed to outsiders", async () => {
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/ui?sessionId=x`, { headers: throughTunnel });
    const [error] = await once(socket, "error");
    assert.match(error.message, /403/);
  });

  test("a bad phone number is refused before Twilio is involved", async () => {
    const response = await fetch(`${server.url}/api/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scenarioId: "custom", to: "911" }),
    });
    assert.equal(response.status, 400);
  });

  test("webhooks without Twilio's signature are refused", async () => {
    assert.equal((await fetch(`${server.url}/incoming-call`, { method: "POST" })).status, 403);
    assert.equal((await fromTwilio(server, "/incoming-call", incomingCall, "wrong-token")).status, 403);
  });

  test("malformed requests are refused without details, and the server keeps running", async () => {
    const bad = await fetch(`${server.url}/api/call`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{" });
    assert.equal(bad.status, 400);
    assert.doesNotMatch(await bad.text(), /node_modules|\.js/);

    const upgrade = http.request({
      port: server.port,
      path: "//",
      headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Key": "dGVzdA==", "Sec-WebSocket-Version": "13" },
    });
    upgrade.end();
    const [response] = await once(upgrade, "response");
    assert.equal(response.statusCode, 400);
    assert.equal((await fetch(server.url)).status, 200);
  });

  test("a whole call works, from ringing to summary", async () => {
    const answer = await fromTwilio(server, "/incoming-call", incomingCall);
    assert.equal(answer.status, 200);
    const twiml = await answer.text();
    const parameter = (name) => twiml.match(new RegExp(`name="${name}" value="([^"]+)"`))[1];
    const customParameters = { sessionId: parameter("sessionId"), token: parameter("token") };

    const modelConnected = once(realtime, "connection");
    const phone = new WebSocket(`ws://127.0.0.1:${server.port}/media-stream`);
    const fromServer = inbox(phone);
    await once(phone, "open");
    phone.send(JSON.stringify({ event: "start", start: { streamSid: "MZ1", customParameters } }));

    const [model, request] = await modelConnected;
    const toModel = inbox(model);
    assert.equal(request.headers["openai-beta"], undefined, "the retired beta header must be gone");
    assert.match(request.url, /^\/v1\/realtime\?model=gpt-realtime-2\.1$/);

    const setup = await toModel();
    assert.equal(setup.type, "session.update");
    assert.equal(setup.session.type, "realtime");
    assert.deepEqual(setup.session.audio.input.format, { type: "audio/pcmu" });
    assert.deepEqual(setup.session.audio.output.format, { type: "audio/pcmu" });
    model.send(JSON.stringify({ type: "session.updated" }));
    assert.match((await toModel()).response.instructions, /on behalf of/);

    const delta = Buffer.alloc(160).toString("base64");
    model.send(JSON.stringify({ type: "response.output_audio.delta", item_id: "i1", content_index: 0, delta }));
    assert.deepEqual(await fromServer(), { event: "media", streamSid: "MZ1", media: { payload: delta } });
    const mark = await fromServer();
    model.send(JSON.stringify({ type: "response.output_audio_transcript.done", transcript: "Hello." }));
    model.send(JSON.stringify({ type: "response.done", response: { status: "completed", output: [{ type: "message" }] } }));
    phone.send(JSON.stringify({ event: "mark", mark: mark.mark }));
    assert.equal((await toModel()).session.audio.input.turn_detection.interrupt_response, true);

    phone.send(JSON.stringify({ event: "stop" }));
    await once(phone, "close");

    const viewer = new WebSocket(`ws://127.0.0.1:${server.port}/ui?sessionId=${customParameters.sessionId}`);
    const seen = inbox(viewer);
    assert.equal((await seen()).text, "Hello.");
    assert.equal((await seen()).outcome.outcome, "commitment");
    viewer.close();
    assert.equal(textRequests.filter((url) => url === "/v1/chat/completions").length, 1, "one summary per call");

    // The token worked once, so nobody can reuse it.
    const second = new WebSocket(`ws://127.0.0.1:${server.port}/media-stream`);
    await once(second, "open");
    second.send(JSON.stringify({ event: "start", start: { streamSid: "MZ2", customParameters } }));
    await once(second, "close");
  });
});

describe("with a password", () => {
  let server;
  before(async () => (server = await startServer({ APP_PASSWORD: "correct horse battery" })));

  const signIn = (password) =>
    fetch(`${server.url}/login`, { method: "POST", body: new URLSearchParams({ password }), headers: throughTunnel, redirect: "manual" });

  test("pages lead to the sign-in page and the API says why", async () => {
    const page = await fetch(server.url, { headers: { Accept: "text/html" }, redirect: "manual" });
    assert.equal(page.headers.get("location"), "/login");
    assert.equal((await fetch(`${server.url}/api/sessions`)).status, 401);
    assert.equal((await fetch(`${server.url}/login`)).status, 200);
  });

  test("a wrong password gets nothing", async () => {
    assert.equal((await signIn("guess")).headers.get("set-cookie"), null);
  });

  test("the right password opens the app through a tunnel", async () => {
    const cookie = (await signIn("correct horse battery")).headers.get("set-cookie");
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    const response = await fetch(`${server.url}/api/sessions`, { headers: { ...throughTunnel, Cookie: cookie.split(";")[0] } });
    assert.equal(response.status, 200);
  });
});

describe("with a retired AI model", () => {
  test("a call is refused before anyone's phone rings", async () => {
    const server = await startServer({ OPENAI_REALTIME_MODEL: "gpt-4o-realtime-preview-2024-12-17" });
    const response = await fetch(`${server.url}/api/call`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scenarioId: "custom", to: "+13105550111" }),
    });
    assert.equal(response.status, 503);
    assert.match((await response.json()).error, /shut down/);
  });
});
