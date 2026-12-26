# Verification — Interview Lab

Verified October 4, 2026 on Windows, Node 24.14, local Chrome and the built frontend served by the compiled Express API at http://localhost:5004. This is a local URL, not a hosted demo.

| Check                            | Result                                                                                                                                                                                                                                                                                                                 |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| npm install                      | Both repositories succeed; 0 reported vulnerabilities                                                                                                                                                                                                                                                                  |
| npm run lint / typecheck / build | Both pass                                                                                                                                                                                                                                                                                                              |
| Frontend tests                   | 7 pass: valid setup, consent, retry ID, draft retention, successful advance, safe text rendering, saved review                                                                                                                                                                                                         |
| Backend tests                    | 12 pass: auth/CSRF/origin, 3+1 state transitions, replay/stale requests, isolation/deletion, quota/input limits, consent/global budget, provider failure/timeout/malformed plan, invented evidence rejection, in-flight concurrency, schema rules, JSON restart, authenticated Markdown export, and Mongo storage test |
| Mongo test                       | Real MongoMemoryServer 7.0.14; indexes, foreign-owner isolation, atomic quota reservation, conditional version writes, unique creation IDs and restart persistence                                                                                                                                                     |
| Deterministic evaluations        | 9/9: valid plan, duplicates, invented context, exact answer excerpts, invented evidence, unsupported praise, weak answer, follow-up permission, focus templates                                                                                                                                                        |
| Browser journey                  | Demo entry → synthetic context → 3 primary questions + 1 follow-up → saved review; mid-round refresh resumes correctly; completed review survives API restart; history reopening, keeping a session and confirmed deletion verified                                                                                    |
| File export                      | Real authenticated Markdown response saved by Chrome; inspected disclosure and answer content. Automation's transient download permission originally canceled downloads; keeping browser permission active verified the saved file                                                                                     |
| Mobile menu                      | Open/close, Escape, focus return, background inert and closed-sidebar inert verified                                                                                                                                                                                                                                   |
| Responsive                       | No horizontal overflow at 320, 375, 430, 768, 1024 and 1440px; actual desktop/mobile screenshots captured                                                                                                                                                                                                              |
| Automated accessibility          | axe-core 4.12.1: 0 violations, 0 incomplete for setup and review at desktop and 375px                                                                                                                                                                                                                                  |
| Reduced motion                   | Emulated preference honored; sidebar transition 0s                                                                                                                                                                                                                                                                     |
| Browser console/errors           | No unexpected application errors observed during demo journey                                                                                                                                                                                                                                                          |
| Bundle                           | Built JS 176.72KB / gzip 56.43KB; CSS 20.75KB / gzip 5.09KB (before formatting-only changes)                                                                                                                                                                                                                           |

## Distinctions and limitations

Demo behavior and persistent local sessions were exercised with the real browser/API. Live provider paths use injected responses in tests; real Gemini/OpenAI calls have **not** been executed. Deterministic cases validate schema/evidence/rubric policies, not live model relevance, bias or technical accuracy. No Lighthouse, scale, hiring quality, cost savings or production adoption claims are made. No hosted deployment or Docker image was verified.

The initial local demo session limit was explicitly raised to 50 for browser testing. Committed defaults remain 10 requests/user/day, global 30 live attempts/day. A complete demo round uses 5 requests. Quotas count failed provider attempts conservatively.

Remaining: Gemini key, dedicated Mongo deployment, HTTPS Node preview host, and live synthetic quality review. Single-instance locks/IP limits, text-only résumé import, no voice/PDF ingestion, no password recovery/email verification or automated retention. Existing production was not modified.

Packaged same-origin release: `npm run prepare:web` passes with full WEB_REF=ea0e492bb71f5098f76797ff0e97674e1b7e3d26. Browser starts a practice session with the packaged frontend and compiled API. Use a full 40-character SHA when pinning a commit; abbreviated SHA fetches are unsupported. Frontend GitHub CI passed for that revision.

## Live Gemini configuration check

The owner supplied a key, saved only in the API ignored `.env`. Two direct synthetic provider requests passed using gemini-3.5-flash-lite: 3-question plan (357 tokens) and feedback with 2 exact answer excerpts (606 tokens). The prior gemini-2.5-flash-lite returned 404 for the new account, so the default was updated. This verifies live structured output and quote validation, not model quality or a hosted/account browser journey. Public demo remains local rubric only; real account UI still requires MongoDB. No billing settings were changed. Earlier missing-key statements above describe the initial checkpoint.

## Atlas-backed live journey verified

A new dedicated interview_lab_v1 database was created. Atlas connectivity and additive index migration passed; initial database had no collections. Credentials are only in the ignored API .env. Local startup now uses STORE=mongo, DEMO_MODE=false and AI_PROVIDER=gemini at localhost:5004.

A synthetic browser account completed 3 live questions + 1 live follow-up with consent, answer-grounded feedback and saved review. Review persisted after refresh and API restart. Authenticated Markdown export returned 200 with attachment and live disclosure. No page errors observed. Test account signed out; owner can create their own app account. This verifies the live local flow, not hiring accuracy or hosted deployment. Public HTTPS hosting remains pending; no billing settings changed.


## Audio, video and fullscreen simulation

Four formats: text, audio, video and fullscreen simulation. Browser speech synthesis reads questions; a replay button is available. Audio recording is bounded to 2 minutes per answer and a 4 MB API upload. With separate explicit consent, the server sends audio to Gemini and validates an editable transcript. Transcription shares the existing per-user and global daily request budgets; a full spoken round can use 7–9 requests including question generation and feedback. Errors retain the local clip for retry; cancellation and device cleanup are supported. Local/demo mode never calls a provider. OpenAI-only configuration currently supports typed feedback, not transcription.

Camera preview and optional per-answer video recording stay in the browser. A local video download must be saved before leaving the room. Video recordings are bounded to approximately 20 MB / 2 minutes and never uploaded. Raw audio is transiently buffered for provider processing and is not stored in MongoDB; edited answers and interruption events are persisted. Google provider data policies still apply to audio sent for transcription.

Simulation requests fullscreen through a user action and requires camera/microphone permission. Exiting fullscreen, hiding the page or losing a media track pauses answering; resuming requires another user action. Start/exit/return, page-hidden, window-blur and device-loss events are bounded, owner-authorized and deduplicated. These are untrusted client signals, not proof of cheating. There is no gaze tracking, face analysis, screen capture or guarantee against external assistance. The API checks client-reported device/fullscreen state; a modified client can bypass those assertions. Event syncing is best effort, with a visible manual retry; unsynced events may be lost when leaving the page.

Requires HTTPS or localhost, supported MediaRecorder formats and device permissions. Some mobile browsers do not support fullscreen; use audio/video practice in that case. The app asks for them when an audio, video or simulation room opens. Camera and microphone stop when leaving the room.

Verification: 10 frontend tests (media devices/fullscreen mocked), 15 backend tests including real MongoMemoryServer, lint and production builds pass. Live authenticated Gemini transcription of a synthetic SAPI spoken sentence returned the expected text in 2,031 ms (one local sample, not a benchmark). Chrome used synthetic canvas/audio streams to verify actual fullscreen entry, exit, pause, resume, native MediaRecorder, local video download (85,598 bytes), and Atlas-persisted interruption events. Physical camera/microphone quality and Safari/mobile OS support still need owner-device testing. No new public deployment or dependencies.

Final browser layout checks passed at 320, 375, 430, 768, 1024 and 1440 px with no horizontal overflow. Axe reported 0 violations in the media room; its video-caption manual check applies to the muted local preview, which contains no audio playback. Physical-device verification remains pending.


## Netlify release preparation — October 5, 2026

Added an Express-to-Netlify Functions adapter (`serverless-http`) with same-origin `/api/*` and `/health` rewrites plus static Vite output. Refactored startup into an async runtime factory; local Node server behavior is retained. Serverless runtime requires MongoDB, uses production secure cookies and reuses initialized connections per warm worker. Frontend build is pinned to ecee40d563798147b4120ebf0f1f64ccba99a444. No credentials enter Git, frontend assets or deployment config.

Verification: 16 backend tests pass, including serverless cookie serialization, sign-in identity, CSRF rejection, path normalization and base64 audio parsing. Build/lint pass and an ESM function bundle builds successfully. Dependency audit: 0 vulnerabilities. This verifies the adapter locally; Netlify cloud bundling and the hosted user journey remain pending.

Deployment plan: new `shivansh-interview-lab` project in the existing `shivansh-verma13` Netlify team, sourced from MERN-gpt-Backend `upgrade/interview-lab`; root base directory, build `npm run build && npm run prepare:web`, publish `web`, functions `netlify/functions`. Required runtime secrets: existing GEMINI_API_KEY and MONGODB_URL, plus STORE=mongo, MONGODB_DB=interview_lab_v1, DEMO_MODE=false, AI_PROVIDER=gemini, GEMINI_MODEL=gemini-3.5-flash-lite, NODE_ENV=production, AI_DAILY_LIMIT=10 and AI_GLOBAL_DAILY_LIMIT=30. APP_ORIGIN uses the site's platform URL or an explicit exact HTTPS origin. No WEB_DIST in serverless mode.

The local database/account records will be reused; startup creates existing additive indexes idempotently and deletes nothing. Rollback: restore the prior Netlify deploy/revision while retaining MongoDB data; existing Portfolio and original MERN GPT deployments are untouched. No paid plan or resource upgrade is used. Hosting consumes the team's existing build/function allowances; keep spending settings unchanged. Exact account allowances and cloud verification still need checking before publish.

Limitations: Netlify may use multiple workers. In-memory request locks/IP counters are best effort per worker, not distributed protection; MongoDB owner/version writes, unique replay indexes and atomic daily provider budgets remain authoritative. Not a claim of production scale or a public hiring service. Free-form audio input is bounded by bytes and timeouts; recording duration is bounded by the client, not independent server media decoding.

Earlier credential-transfer blocker resolved on October 5. See the hosted release checkpoint below for the current database connection blocker.

## Hosted release checkpoint — October 5, 2026

- Existing Gemini API and MongoDB credentials were transferred to Netlify for deployment. Credentials are masked server environment values; none are in Git or frontend assets.
- New project: https://shivansh-interview-lab.netlify.app/ in shivansh-verma13, Free Legacy ($0), no paid resources, domain changes or Atlas access changes.
- Netlify builds the backend upgrade/interview-lab branch and a pinned frontend revision. Static publishing and cloud function bundling passed; deploy c6b0e15 / 6ac2a4f4d2d382000881d2c9 published successfully.
- Fixed production dev-dependency installation and repeated builds with isolated frontend staging checkouts. Scanner stays enabled for credentials; only public configuration constants are omitted from value matching.
- Readiness is blocked: GET /health returns 503. Privacy-safe function logs show function_initialization_failed, category database_connection after about 5 seconds (MongoServerSelectionError). Atlas network access is a likely cause, not yet confirmed. Atlas browser is signed out; owner login requested before inspection.
- Backend: all 16 tests pass, lint/build pass. Repeatable frontend release packaging against ecee40d563798147b4120ebf0f1f64ccba99a444 passed under NODE_ENV=production. Local Gemini/Atlas verification remains valid; no hosted AI success is claimed.
- Resume: inspect Atlas network access and cluster status after owner login; fix the confirmed blocker. Run work/verify-hosted-interview.mjs for real hosted questions, feedback, saved review, replay, HTTPS cookie and CSRF checks. Browser verify login/history/review plus audio consent/transcription; keep physical hardware and live browser speech service testing separate from synthetic tests.
- Then update this status, public portfolio project links and case study only after the hosted journey passes.


## Verified hosted release — October 5, 2026

Earlier MongoDB deployment blockers are resolved. Live URL: https://shivansh-interview-lab.netlify.app/ . API: https://shivansh-interview-lab-api.onrender.com . Netlify proxies same-origin API requests to Render, preserving secure session cookies and CSRF validation. Secrets remain server-side.

Hosted verification used synthetic data: signup/login, real Gemini three-question interview plus one follow-up, exact feedback quote validation, UUID replay, MongoDB reload/history, Markdown export and missing-CSRF rejection all passed. A synthetic spoken WAV produced a real Gemini transcript; the interview version and answer count stayed unchanged until submission. The live browser rendered the saved review with no captured console warnings/errors and no horizontal overflow at its observed 552px viewport. Desktop/mobile responsive checks and simulated media/fullscreen checks were previously performed locally; the browser viewport override did not change the hosted browser's actual width. Physical camera/microphone and browser speech-service behavior still need owner device verification.

Checks: frontend lint/build passed; backend lint/typecheck/build and 18 tests passed; nine deterministic AI evaluation cases passed. GitHub Quality checks run 37229146025 passed after making the compiled runtime import lazy. No independent Sonar scan is claimed.

Free Render services sleep after 15 minutes idle and may take about a minute to wake. Public AI limits remain 10 requests/user/day and 30 requests/day globally; these are request limits, not a currency guarantee. Fullscreen interruption tracking cannot prevent help from another device. No paid resources or domain changes were introduced.
