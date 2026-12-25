# GiveMeVoice

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D20-brightgreen)](https://nodejs.org/)
[![Demo](https://img.shields.io/badge/demo-watch%20a%20real%20call-red)](https://drive.google.com/file/d/1ycTWV5zDU4iZj2_g7Y_bovpN3GTDRUfs/view?usp=sharing)

**Voice-first agent that places and answers real phone calls on behalf of a user**—in the callee’s language for the call, with a **live transcript** and **summary in the user’s language** (e.g. Hindi). Built with **Twilio** (PSTN + Media Streams) and **OpenAI Realtime** (speech-to-speech), plus a small **Express** server and browser UI.

> The phone call is the barrier. GiveMeVoice is the follow-through: dial, negotiate, answer, record, summarize.

## Demo

**[Watch GiveMeVoice place a real phone call](https://drive.google.com/file/d/1ycTWV5zDU4iZj2_g7Y_bovpN3GTDRUfs/view?usp=sharing)** — a full outbound call end to end: the agent dialing and speaking, the live transcript streaming into the UI, and the structured JSON call-outcome summary at hang-up.

## Table of contents

- [Demo](#demo)
- [Features](#features)
- [Stack](#stack)
- [Requirements](#requirements)
- [Quick start](#quick-start)
- [Full local setup: real calls and ngrok](#full-local-setup-real-calls-and-ngrok)
- [Configuration](#configuration)
- [Real calls with Twilio trial](#real-calls-with-twilio-trial)
- [Real calls with paid Twilio](#real-calls-with-paid-twilio)
- [Architecture](#architecture)
- [HTTP & WebSocket routes](#http--websocket-routes)
- [Costs](#costs)
- [Troubleshooting](#troubleshooting)
- [Safety & compliance](#safety--compliance)
- [Who can use the app](#who-can-use-the-app)
- [Tests](#tests)
- [Repository layout](#repository-layout)
- [Background](#background)
- [Contributing](#contributing)
- [License](#license)

## Features

- **Outbound & Inbound calls** via Twilio; **real-time voice** via OpenAI Realtime bridged over μ-law audio.
- **Inbound Persona Options**: The agent can act on your behalf to answer calls, speak in a custom designated language, and operate under personalized instructions.
- **Live UI**: transcript, optional line-by-line translation, post-call **outcome** JSON (commitment / partial / refused / unclear + next steps).
- **Mock mode**: full UI rehearsal with **no** Twilio, OpenAI, or tunnel—canned dialogue and outcome.
- **Scenarios** (prompted flows): landlord habitability (CA §1941.1 framing), utility hardship, wage-claim intake info, school records, and inbound message taking—see `prompts.js`.
- Agent framed as **acting on the user’s behalf**; disclaims **legal advice**; prompted to say in its first turn that it is an assistant acting for the user.

## Stack

| Layer | Technology |
|-------|------------|
| Runtime | Node.js 20+ (ES modules) |
| Server | Express, [`ws`](https://github.com/websockets/ws) |
| Telephony | [Twilio Voice](https://www.twilio.com/docs/voice) + [Media Streams](https://www.twilio.com/docs/voice/twiml/stream) |
| Voice AI | [OpenAI Realtime API](https://platform.openai.com/docs/guides/realtime) |
| Text | OpenAI Chat Completions (translation + structured summary) |

## Requirements

- **Node.js** ≥ 20  
- **Mock only:** nothing else.  
- **Real calls:** [Twilio](https://www.twilio.com) account + Voice number, [OpenAI](https://platform.openai.com) API key with billing, public **HTTPS/WSS** URL (e.g. [ngrok](https://ngrok.com)) pointing at this server.

## Quick start

After you clone the repo:

```bash
git clone https://github.com/5ham5h33r/GiveMeVoice.git
cd GiveMeVoice
npm install
npm start
```

Open **http://localhost:5050** in the browser (use a real `http://` URL so WebSockets work—not `file://`).

- **Try the UI without phones or APIs:** click **Run mock call (free — no phone, no APIs)**. No `.env` file required.
- **Place or receive real calls:** you need a filled-in `.env`, **and** a public HTTPS URL (usually **ngrok**) so Twilio can reach your laptop. Follow **[Full local setup: real calls and ngrok](#full-local-setup-real-calls-and-ngrok)** below.

```bash
# optional: watch mode
npm run dev
```

## Full local setup: real calls and ngrok

Twilio runs in the cloud. It must **POST** webhooks to your server and open a **WSS** media stream to your machine. **`localhost` is not reachable from the internet**, so on your own computer you expose port `5050` (or whatever you set in `PORT`) with a tunnel. This repo assumes **[ngrok](https://ngrok.com/)**; any similar HTTPS + WebSocket–capable tunnel works if you point Twilio at it the same way.

### 1. Install dependencies and create `.env`

```bash
cd GiveMeVoice
npm install
cp .env.example .env
# Windows (cmd/PowerShell):  copy .env.example .env
```

Edit `.env` and set at least: `OPENAI_API_KEY`, `TWILIO_ACCOUNT_SID` (must start with `AC`), `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER` (E.164, e.g. `+15551234567`). You can leave `PUBLIC_HOSTNAME` empty until step 4.

### 2. Start GiveMeVoice (first terminal)

```bash
npm start
```

Leave this running. Confirm the log shows the server on **http://localhost:5050** (or your `PORT`).

### 3. Start ngrok (second terminal)

1. Install ngrok: [ngrok download](https://ngrok.com/download). One-time setup: add your authtoken from the [ngrok dashboard](https://dashboard.ngrok.com/) (`ngrok config add-authtoken <your-token>`).
2. Open a **new** terminal (keep `npm start` running).
3. Run ngrok on the **same port** as the app (default `5050`):

   ```bash
   ngrok http 5050
   ```

   If you set `PORT=3000` in `.env`, use `ngrok http 3000` instead.

4. In the ngrok terminal output, find the **Forwarding** line, for example:

   ```text
   Forwarding   https://monsoon-example.ngrok-free.dev -> http://localhost:5050
   ```

   Copy **only the hostname** — here `monsoon-example.ngrok-free.dev`.  
   **Do not** include `https://`, paths, or query strings. That string is your `PUBLIC_HOSTNAME`.

5. Optional: open **http://127.0.0.1:4040** for ngrok’s local inspector (every HTTP request Twilio sends will show up there — useful when debugging webhooks).

### 4. Put the hostname in `.env` and restart Node

In `.env`:

```env
PUBLIC_HOSTNAME=monsoon-example.ngrok-free.dev
```

Stop the server (Ctrl+C in the first terminal) and run `npm start` again. The startup log should print your public host so you know Twilio and WSS URLs will match.

### 5. Point Twilio at this tunnel (inbound)

For **incoming** calls to your Twilio number:

1. [Twilio Console](https://console.twilio.com/) → **Phone Numbers** → **Manage** → **Active numbers** → select your Voice number.
2. Under **Voice Configuration**, set **A call comes in** to **Webhook** (or compatible handler).
3. URL: `https://<PUBLIC_HOSTNAME>/incoming-call` — for example `https://monsoon-example.ngrok-free.dev/incoming-call`.
4. HTTP method: **POST** → **Save**.

Outbound calls use URLs built from `PUBLIC_HOSTNAME` when the app creates the call; they still require ngrok (or your deployed host) to be up and the hostname to match.

### 6. Use the app

- **Outbound:** [http://localhost:5050](http://localhost:5050) — choose a scenario and place a call.
- **Inbound:** [http://localhost:5050/inbound](http://localhost:5050/inbound) — set persona/language, save, then call your Twilio number.

### ngrok checklist (when something fails)

| Check | Why it matters |
|--------|----------------|
| **Two processes running** | `npm start` **and** `ngrok http <PORT>` must both be active while you test. |
| **Same port** | `ngrok http` port = `PORT` in `.env` (default `5050`). |
| **No `https://` in `PUBLIC_HOSTNAME`** | Should be hostname only, e.g. `something.ngrok-free.dev`. |
| **Restart after `.env` change** | Node only reads env at startup. |
| **New ngrok URL** | Free ngrok URLs often change when you restart ngrok. Put the new hostname in `.env`, restart the server, and **update the Twilio inbound webhook** to the new `https://…/incoming-call` URL. |
| **Twilio logs** | If Twilio never hits your machine, confirm the webhook URL in Console matches your current `PUBLIC_HOSTNAME`. |

## Configuration

Copy the example env file and edit values:

```bash
cp .env.example .env   # Windows: copy .env.example .env
```

| Variable | Required for real calls | Description |
|----------|-------------------------|-------------|
| `OPENAI_API_KEY` | Yes | OpenAI secret key |
| `TWILIO_ACCOUNT_SID` | Yes | Twilio Account SID |
| `TWILIO_AUTH_TOKEN` | Yes | Twilio Auth Token (**never commit**) |
| `TWILIO_FROM_NUMBER` | Yes | Twilio Voice number, **E.164** (e.g. `+15551234567`) |
| `PUBLIC_HOSTNAME` | Yes | Public host only: `your-subdomain.ngrok.app`—no `https://`, no path |
| `APP_PASSWORD` | No | Lets you use the app from other devices. See [Who can use the app](#who-can-use-the-app) |
| `MAX_CALL_MINUTES` | No | Longest call, 1 to 60 (default `10`) |
| `MAX_CONCURRENT_CALLS` | No | Calls allowed at once (default `2`) |
| `RECORD_CALLS` | No | `false` turns recording off (default `true`) |
| `OPENAI_REALTIME_MODEL` | No | Voice model (default `gpt-realtime-2.1`; `gpt-realtime-2.1-mini` costs less) |
| `OPENAI_TEXT_MODEL` | No | Translation and summary model (default `gpt-6-luna`) |
| `OPENAI_TRANSCRIBE_MODEL` | No | Transcribes the other person (default `gpt-transcribe`) |
| `PORT` | No | HTTP port (default `5050`) |
| `HOST` | No | Address to listen on (default `127.0.0.1`; use `0.0.0.0` on a hosting service) |

If your `.env` still names a `gpt-4o-realtime-preview` model, remove that line. OpenAI shut those models down in May 2026, along with the beta version of the Realtime API. The server refuses real calls and says why, so nobody's phone rings for a call that can't work.

**Security:** Add `.env` to `.gitignore` (already listed). Rotate keys if exposed.

## Real calls with Twilio trial

Use a **trial** Twilio project to avoid Twilio charges while developing; you still need **OpenAI billing** for Realtime + chat.

| | Trial | Paid / upgraded Twilio |
|--|-------|-------------------------|
| **Destination numbers** | Only **[Verified Caller IDs](https://www.twilio.com/docs/usage/tutorials/how-to-use-your-free-trial-account)** | Normal dialing per Twilio rules and your region |
| **Cost** | ~$15 promotional credit (typical); see Twilio docs | Metered—see [Voice pricing](https://www.twilio.com/voice/pricing) |
| **Outbound intro** | Often a short “trial account” message before your audio | Normal PSTN behavior |

**Checklist**

1. Buy a **Voice-capable** Twilio number.  
2. Verify **every** number you will dial (Console → Phone Numbers → Manage → Verified Caller IDs).  
3. OpenAI: enable billing + create API key with Realtime access.  
4. Complete **[Full local setup: real calls and ngrok](#full-local-setup-real-calls-and-ngrok)** (two terminals, `PUBLIC_HOSTNAME`, inbound webhook `https://<PUBLIC_HOSTNAME>/incoming-call` if you test inbound).  
5. Open `http://localhost:5050` → fill **Their phone number** in **E.164** → **Make the call on my behalf**.

Trial behavior (verified numbers, trial message) is documented by Twilio:  
[How to use your free trial account](https://www.twilio.com/docs/usage/tutorials/how-to-use-your-free-trial-account).

## Real calls with paid Twilio

1. **Upgrade** Twilio (payment method) when you need unverified destinations and production-style calls—confirm limits in Twilio Console.  
2. Keep the same `.env` contract; `PUBLIC_HOSTNAME` must accept **HTTPS** (`POST /twiml`, status callbacks) and **WSS** (`/media-stream`, `/ui`).  
3. For stability beyond ngrok free URLs, deploy behind HTTPS (e.g. Fly.io, Render, Railway) with WebSocket support. Set `HOST=0.0.0.0` and an `APP_PASSWORD` there.

**Compliance:** Call only numbers and use cases you are allowed to use; obtain consent where required. This project does not provide legal advice.

## Architecture

```mermaid
flowchart LR
    PHONE["Callee's phone<br/>PSTN"]
    TW["Twilio<br/>Voice + Media Streams"]
    UI["Browser UI<br/>form, live transcript, outcome"]

    subgraph NODE["Node · Express + ws"]
        API["POST /api/call<br/>POST /incoming-call"]
        TWIML["POST /twiml<br/>returns TwiML Connect + Stream"]
        MEDIA["WSS /media-stream<br/>audio bridge"]
        STATUS["POST /call-status<br/>triggers summary job"]
    end

    OAI["OpenAI Realtime<br/>speech-to-speech, g711_ulaw"]
    CHAT["OpenAI Chat<br/>translation + outcome JSON"]

    UI -->|HTTP| API
    UI <-->|WSS /ui| MEDIA
    API -->|REST create call| TW
    TW -->|webhook| TWIML
    TWIML -->|Connect Stream| TW
    TW <-->|base64 frames, 8 kHz mu-law| MEDIA
    MEDIA <-->|audio + transcript events| OAI
    TW <-->|voice| PHONE
    TW -->|status callback| STATUS
    STATUS --> CHAT
    CHAT -->|summary| UI
```

Audio is **8 kHz μ-law** end to end through Realtime — no transcode on the hot path. The server forwards base64 media frames in both directions and relays transcript events to the browser over a separate socket, so the UI never sits in the audio path.

### When things go wrong

- **Interruptions.** Twilio plays audio more slowly than the model produces it, so the server tracks what has actually been heard. When the other person speaks, it clears the rest and tells the model exactly where it was cut off.
- **The greeting is the exception.** It says who is calling and that the call is recorded, so it always finishes. Recording starts only after it has been heard.
- **Keypad tones.** A tone can sound like speech. Interruptions are ignored for 1.8 seconds after one.
- **The model disconnects or rejects the call.** The server hangs up, so nobody is left on a silent line, and the page says why.
- **Hanging up.** The agent ends the call itself after saying goodbye. If the other person speaks over the goodbye, it stays on.
- **Runaway calls.** A time limit is enforced twice: by the server, and by Twilio in case the server goes down.
- **Lost status messages.** Calls are marked as finished without waiting for Twilio's webhook.

**Known limits:** calls are kept in memory, so restarting the server loses them. The agent can't press keys in a phone menu; it says the option out loud, and ends the call if that doesn't work.

### Call lifecycle

```mermaid
sequenceDiagram
    participant U as Browser
    participant S as Node server
    participant T as Twilio
    participant C as Callee
    participant O as OpenAI Realtime

    U->>S: POST /api/call (number, scenario)
    S->>T: REST create call
    T->>C: rings
    C-->>T: answers
    T->>S: POST /twiml
    S-->>T: Connect + Stream to WSS /media-stream
    T->>S: WSS open, media frames
    S->>O: greeting, with recording notice
    O-->>S: audio + transcript deltas
    S-->>T: audio frames
    Note over S,T: recording starts once the greeting is heard
    T->>S: audio frames
    S->>O: audio frames (g711_ulaw)
    S-->>U: transcript over WSS /ui
    C-->>T: hangs up
    S->>S: summary job → outcome JSON
    S-->>U: outcome (commitment / partial / refused / unclear)
```

## HTTP & WebSocket routes

| Method / protocol | Path | Purpose |
|-------------------|------|---------|
| `GET` | `/` | Static UI (`public/index.html`) for outbound calls |
| `GET` | `/inbound` | Static UI (`public/inbound.html`) for configuring inbound calls |
| `GET` | `/api/scenarios` | JSON list of scenario ids |
| `POST` | `/api/call` | Start **real** outbound call (requires full `.env`) |
| `POST` | `/api/call/mock` | Start **mock** session (no Twilio/OpenAI) |
| `GET` / `POST` | `/login` | Sign-in page, when `APP_PASSWORD` is set |
| `POST` | `/incoming-call` | Twilio Voice webhook for inbound calls (signed) |
| `POST` | `/twiml` | Twilio Voice webhook, TwiML (signed) |
| `POST` | `/call-status` | Twilio status callback (signed) |
| `WS` | `/ui?sessionId=` | Browser transcript + outcome stream |
| `WS` | `/media-stream` | Twilio Media Stream ↔ OpenAI (one-time token) |

## Costs

Estimates from list prices in December 2026, for a US call. They haven't been checked against real bills.

| Call length | `gpt-realtime-2.1` | `gpt-realtime-2.1-mini` |
|---|---|---|
| 2 minutes | $0.17 to $0.28 | $0.08 to $0.11 |
| 5 minutes | $0.43 to $1.17 | $0.21 to $0.43 |
| 10 minutes | $0.89 to $4.02 | $0.44 to $1.39 |

The low end assumes OpenAI's discount for repeated input always applies, and the high end assumes it never does. Long calls cost more per minute because each reply bills the whole conversation again. About 2 cents a minute of the total is Twilio, plus $1.15 a month for the number.

After each call, the server prints the reply delay and the number of tokens used.

## Troubleshooting

| Symptom | Likely fix |
|---------|------------|
| `503` on **Make the call** | Incomplete `.env`, or a retired model. The message says which |
| `403` in the browser | The app opens only on the computer running it until you set `APP_PASSWORD` |
| `403` in Twilio's logs | `TWILIO_AUTH_TOKEN` or `PUBLIC_HOSTNAME` doesn't match the account or webhook URL |
| Invalid number / not verified | Trial: add callee to **Verified Caller IDs**; use **E.164** `+1…` |
| Silence after answer | ngrok host mismatch; OpenAI key/billing/Realtime access—check server logs |
| No transcript in UI | Use `http://localhost:PORT`, not `file://`; WebSocket must reach same origin |
| TwiML never hits server | `PUBLIC_HOSTNAME` must be publicly reachable; keep ngrok running |
| Port mismatch | `ngrok http` port = `PORT` in `.env` |
| Lost after clone — what order? | See [Full local setup: real calls and ngrok](#full-local-setup-real-calls-and-ngrok): install → `.env` → `npm start` → **second terminal** `ngrok http <PORT>` → set `PUBLIC_HOSTNAME` → restart Node |

## Safety & compliance

- On outbound and inbound calls, the agent is prompted to **say in its first turn that it is an assistant acting on the user’s behalf**, and not to pretend to be human. It does **not** give legal advice. It may **cite** statutes factually, like a scripted caller—not as a lawyer.  
- **Recording:** the greeting says the call is being recorded and transcribed, and recording starts only after that. Some places, including California, need everyone on the call to agree. This isn't legal advice. Set `RECORD_CALLS=false` to turn recording off.
- **User control:** facts and authorization come from the form; the UI shows both sides of the transcript.  
- **Mock data** is synthetic for UI testing only.

## Who can use the app

A tunnel puts the whole server on the internet, not just the Twilio webhooks.

- **Without `APP_PASSWORD`**, the pages and API open only in a browser on the computer running the server.
- **With `APP_PASSWORD`**, they open anywhere after signing in. Ten wrong passwords lock sign-in for 15 minutes.
- **Twilio's requests** must carry a valid signature, and each phone stream needs a token that works once.
- **Other websites** can't use your open session to place calls.

## Tests

```bash
npm test
```

They run the real server against stand-ins for Twilio and OpenAI, so they need no keys, place no calls and cost nothing. GitHub runs them on every push.

## Repository layout

| Path | Role |
|------|------|
| `server.js` | Express app: pages, API, Twilio webhooks, summaries |
| `lib/callBridge.js` | One phone call: Twilio ↔ OpenAI Realtime |
| `lib/realtime.js` | The messages sent to the Realtime API |
| `lib/playback.js` | Tracks how much of the agent's speech has been heard |
| `lib/access.js` | Sign-in, same-site checks, Twilio signatures |
| `lib/callRequest.js` | Checks phone numbers and form input |
| `lib/config.js` | Reads and checks `.env` |
| `test/` | Tests |
| `inbound-config.json` | Configured inbound settings (language, persona) |
| `mockCall.js` | Scripted mock conversation + outcome |
| `prompts.js` | Scenario system prompts |
| `public/` | Static UI (`index.html`, `inbound.html`, `outbound.js`, `inbound.js`, `shared.js`, `style.css`) |
| `.env.example` | Environment template |

## Background

Originated as a **GVO Spring Buildathon 2026** (USC) project—agentic voice access for situations where the PSTN call itself is the barrier (language, time, anxiety, disability, power imbalance).

<details>
<summary><strong>Optional: 3-minute demo narrative</strong></summary>

1. **Hook:** Many tenants cannot run a high-stakes English call with a landlord; navigation tools stop at “what to do,” not “doing the call.”  
2. **UI:** Show scenario + language + “acts on your behalf” copy.  
3. **Live call:** Teammate answers as the office; agent opens, states issue, cites §1941.1 calmly, negotiates time.  
4. **Hang up:** Outcome + next steps appear in the user’s language.  
5. **Roadmap:** Other scenarios, escalation partners—see issues / PRs.

</details>

## Contributing

Issues and pull requests are welcome. For real-call changes, avoid committing secrets; use `.env` locally only.

## License

[MIT](LICENSE).
