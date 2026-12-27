# Meridian

A cross-platform desktop AI assistant built with Electron and Node.js. Meridian combines screen context, dual-speaker audio transcription (microphone + system loopback), grounded company dossiers, and a Manifest V3 browser companion—backed by a multi-region hedged Vertex AI streaming client and a 1,200 ms fast decision router.

Licensed under **GPL-3.0-or-later** (see [`LICENSE`](LICENSE)).

---

## Key capabilities

- **Hedged parallel Vertex AI streaming (`src/vertex-ai.js`)**: Pure-Node RS256 service-account JWT signing and Application Default Credentials support. Fires `[preferredLocation, 'global', 'us-central1', 'europe-west2']` concurrently over SSE, aborts losing regions on the first chunk, retries `429`/`409`/`5xx` with jittered backoff, races `ReadableStream` reads against `AbortSignal`, enforces a 20 s first-chunk deadline (+1 retry round) with a 15 s silent watchdog keep-alive, and falls back to a 45 s hedged `:generateContent` call only if zero chunks were displayed.
- **1,200 ms cross-provider decision routing (`src/decisions.js`, `src/llm.js`)**: Routes fast gating and routing decisions across all providers through Gemini Decision 1 with a hard 1,200 ms timeout and graceful fallback.
- **Dual-speaker transcription & cross-talk isolation**: Separates microphone ("You") and system loopback audio ("Them") with cross-talk suppression, curated Gemini voice models, local `whisper.cpp` fallback, and an independent floating transcript card.
- **Grounded company dossiers & conversation intelligence (`src/company-dossier.js`, `src/claim-verifier.js`, `src/followup-resolver.js`, `src/latency-tracer.js`)**: Persisted session dossiers backed by non-streaming Vertex grounded search, follow-up disambiguation, and end-to-end latency tracing.
- **Browser companion extension (`companion-extension/`, `src/companion-server.js`)**: Manifest V3 Chrome extension feeding page context to a localhost server with tested secret redaction (strips API keys, JWTs, GitHub tokens, and private key blocks before text reaches prompts) and black-screenshot fallback.
- **Multi-provider bring-your-own-key support**: Google Cloud Vertex AI, Google Gemini, OpenAI, Anthropic, Azure AI Foundry, and OpenAI-compatible endpoints, with live provider/thinking keyboard shortcuts and status pill.

---

## Running from source

Requires **Node.js `>=22.12.0`**.

```bash
git clone https://github.com/Razor573/meridian.git
cd meridian
npm install
npm start
```

### Running the test suite

Meridian uses Node's built-in `node:test` runner:

```bash
npm test
```

### Packaging

```bash
npm run dist:win    # Windows x64 NSIS installer
npm run dist:mac    # macOS arm64 + x64 zip
npm run dist:linux  # Linux AppImage
```

---

## Responsible use

Window capture exclusion is OS-dependent and best-effort. Meridian is intended for personal notes, study, practice, and accessibility workflows where you have permission to use an assistant. Using a hidden assistant during proctored exams, job interviews, or recorded meetings may violate institutional policies or local consent laws.

---

## Origin & attribution

Meridian originated in October 2026 from [`Blueturboguy07/cue`](https://github.com/Blueturboguy07/cue) (GPL-3.0-or-later, commit `18f3887`), which provided the initial Electron shell, audio capture plumbing, local Whisper integration, and base provider scaffolding. Because subsequent development diverged substantially (+29,000 lines across 78+ files, including the Vertex AI hedging engine, decision router, browser companion, dossiers, security hardening, and test suites), Meridian is maintained here as its own standalone GPL-3.0 repository with complete upstream git history preserved. Local transcription uses [whisper.cpp](https://github.com/ggml-org/whisper.cpp) (MIT). See [`NOTICE`](NOTICE) and [`LICENSE`](LICENSE).
