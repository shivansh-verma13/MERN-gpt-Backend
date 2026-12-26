# Deployment and recovery

Current status (October 5, 2026): the hosted release is verified. See the verified hosted release checkpoint under Dated history for what was checked. Earlier checkpoints describe the resolved connection failure.

## How the live site is set up

| Part | Runs on | Built from |
| --- | --- | --- |
| Web app and `/api` proxy | Netlify, https://shivansh-interview-lab.netlify.app/ | API repository `master` (`netlify.toml`), which builds the web commit in `WEB_REF` |
| API | Render, https://shivansh-interview-lab-api.onrender.com | API repository `master` (`render.yaml`) |
| Database | MongoDB Atlas, `interview_lab_v1` | |

`netlify/functions/api.mjs` forwards `/api/*` and `/health` to Render, so the browser sees one origin. It adds the visitor's IP address and country, plus `PROXY_SECRET` so the API can trust them.

Settings kept in the dashboards, never in Git:

- **Render:** `PROXY_SECRET`, `GEMINI_API_KEY`, `MONGODB_URL`. The other values are listed in `render.yaml`. The production branch must be `master`.
- **Netlify:** `API_ORIGIN` (the Render HTTPS address) and `PROXY_SECRET`. The production branch must be `master`.

`PROXY_SECRET` must hold the same value on Netlify and Render. If it is missing or differs, the API can't tell where anyone is, so everyone gets no-AI practice and visitors share the proxy's request limits.

## Releasing

Deploy the API before the web app.

1. Set the same long random `PROXY_SECRET` on Render and Netlify.
2. Note the revisions that are live now, for rollback. Stop Netlify from publishing automatically until step 5.
3. Push the web repository first. Set `WEB_REF` in the API repository's `netlify.toml` to that full web commit SHA, then push the API repository.
4. Deploy the API on Render and wait for `/health` to answer.
5. Publish the Netlify site. Until the new proxy is live, visitors get no-AI practice.

Then check:

1. `/health` on the live site.
2. `/api/config` from a supported country shows `regionBlocked: false`.
3. Sign in, run one practice round, then open the history and an older saved session. A live round spends some of the day's AI requests.
4. Download a review, and confirm that another account can't open your session.

## Other ways to host

`npm run prepare:web` clones the web repository into a new `.interview-release-web-*` folder, builds the revision in `WEB_REF` (`master` if unset; use a full commit SHA to pin it) and copies the result to `web/`. Then run `npm ci && npm run build` and `npm start` with `WEB_DIST=./web`, `APP_ORIGIN=https://your-host` and `NODE_ENV=production`. The `Dockerfile` does the same and accepts `WEB_REF` as a build argument.

These setups, and a Netlify site without `API_ORIGIN`, don't send the visitor's country. In production they therefore offer no-AI practice only, unless you put a proxy in front that sends the same headers as `netlify/functions/api.mjs`.

For a synthetic preview, set `DEMO_MODE=true` and `AI_PROVIDER=demo`, keep `DEMO_FILE` on a persistent disk and run one instance. Don't invite real résumés.

## Database

Node.js 22.24 or newer is required, because the API uses MongoDB driver 8. The database server must be MongoDB 4.4 or newer.

Startup and `npm run migrate` create the indexes, and running them again is safe. v1 collections stay recoverable; v2 adds interview owner and creation-time indexes and a unique index that blocks duplicate sessions. Nothing is deleted. Prefer a fresh database, and back up an existing one before migrating it.

## Rollback

Point Render and Netlify back at the revisions that were live before the release. Roll back the API and web app together. Leave the added indexes and collections in place, and never remove a production collection to undo a code release. The original chat app is at the tag `gpt-3.5-original`; it is a different application, not a rollback target for Interview Lab data.

## Operational limits

Run one API instance: request counts, sign-in counts and in-progress locks live in memory. Each visitor gets 10 sign-up or sign-in tries and 100 other requests a minute, and each email 8 failed sign-ins in 15 minutes. The daily defaults are 10 practice requests per account and 30 live AI requests in total; they are request counts, not a money budget, and are not refunded when the provider fails. Each account keeps up to 50 sessions. There is no automatic data retention, email verification, password recovery or admin deletion tool. Watch host logs, provider usage, readiness and database backups. Cancelling a request can't guarantee that the provider stops working on it.

## Dated history

The entries below record what was true on their date, including branch names used then.

## Netlify release preparation — October 5, 2026

Added an Express-to-Netlify Functions adapter (`serverless-http`) with same-origin `/api/*` and `/health` rewrites plus static Vite output. Refactored startup into an async runtime factory; local Node server behavior is retained. Serverless runtime requires MongoDB, uses production secure cookies and reuses initialized connections per warm worker. Frontend build is pinned to ecee40d563798147b4120ebf0f1f64ccba99a444. No credentials enter Git, frontend assets or deployment config.

Verification: 16 backend tests pass, including serverless cookie serialization, sign-in identity, CSRF rejection, path normalization and base64 audio parsing. Build/lint pass and an ESM function bundle builds successfully. Dependency audit: 0 vulnerabilities. This verifies the adapter locally; Netlify cloud bundling and the hosted user journey remain pending.

Deployment plan: new `shivansh-interview-lab` project in the existing `shivansh-verma13` Netlify team, sourced from MERN-gpt-Backend `upgrade/interview-lab`; root base directory, build `npm run build && npm run prepare:web`, publish `web`, functions `netlify/functions`. Required runtime secrets: existing GEMINI_API_KEY and MONGODB_URL, plus STORE=mongo, MONGODB_DB=interview_lab_v1, DEMO_MODE=false, AI_PROVIDER=gemini, GEMINI_MODEL=gemini-3.5-flash-lite, NODE_ENV=production, AI_DAILY_LIMIT=10 and AI_GLOBAL_DAILY_LIMIT=30. APP_ORIGIN uses the site's platform URL or an explicit exact HTTPS origin. No WEB_DIST in serverless mode.

The local database/account records will be reused; startup creates existing additive indexes idempotently and deletes nothing. Rollback: restore the prior Netlify deploy/revision while retaining MongoDB data; existing Portfolio and original MERN GPT deployments are untouched. No paid plan or resource upgrade is authorized. Hosting consumes the team's existing build/function allowances; keep spending settings unchanged. Exact account allowances and cloud verification still need checking before publish.

Limitations: Netlify may use multiple workers. In-memory request locks/IP counters are best effort per worker, not distributed protection; MongoDB owner/version writes, unique replay indexes and atomic daily provider budgets remain authoritative. Not a claim of production scale or a public hiring service. Free-form audio input is bounded by bytes and timeouts; recording duration is bounded by the client, not independent server media decoding.

Earlier credential-transfer blocker resolved by explicit owner approval on October 5. See the hosted release checkpoint below for the current database connection blocker.

## Hosted release checkpoint — October 5, 2026

- Owner explicitly approved transferring existing Gemini API and MongoDB credentials to Netlify and deploying. Credentials are masked server environment values; none are in Git or frontend assets.
- New project: https://shivansh-interview-lab.netlify.app/ in shivansh-verma13, Free Legacy ($0), no paid resources, domain changes or Atlas access changes.
- Netlify builds the backend upgrade/interview-lab branch and a pinned frontend revision. Static publishing and cloud function bundling passed; deploy c6b0e15 / 6ac2a4f4d2d382000881d2c9 published successfully.
- Fixed production dev-dependency installation and repeated builds with isolated frontend staging checkouts. Scanner stays enabled for credentials; only public configuration constants are omitted from value matching.
- Readiness is blocked: GET /health returns 503. Privacy-safe function logs show function_initialization_failed, category database_connection after about 5 seconds (MongoServerSelectionError). Atlas network access is a likely cause, not yet confirmed. Atlas browser is signed out; owner login requested before inspection. Do not widen network access without explicit approval.
- Backend: all 16 tests pass, lint/build pass. Repeatable frontend release packaging against ecee40d563798147b4120ebf0f1f64ccba99a444 passed under NODE_ENV=production. Local Gemini/Atlas verification remains valid; no hosted AI success is claimed.
- Resume: inspect Atlas network access and cluster status after owner login; fix the confirmed blocker with appropriate authorization. Run work/verify-hosted-interview.mjs for real hosted questions, feedback, saved review, replay, HTTPS cookie and CSRF checks. Browser verify login/history/review plus audio consent/transcription; keep physical hardware and live browser speech service testing separate from synthetic tests.
- Then update this status, public portfolio project links and case study only after the hosted journey passes. No AI watermark or assistant attribution was added to commits. Next product remains Notes; do not start it yet.


## Verified hosted release — October 5, 2026

Earlier MongoDB deployment blockers are resolved. Live URL: https://shivansh-interview-lab.netlify.app/ . API: https://shivansh-interview-lab-api.onrender.com . Netlify proxies same-origin API requests to Render, preserving secure session cookies and CSRF validation. Render uses an Atlas user restricted to read/write on interview_lab_v1. Only the explicitly approved shared Render outbound ranges 74.220.52.0/24 and 74.220.60.0/24 were added; no all-IP rule was added. Secrets remain server-side.

Hosted verification used synthetic data: signup/login, real Gemini three-question interview plus one follow-up, exact feedback quote validation, UUID replay, MongoDB reload/history, Markdown export and missing-CSRF rejection all passed. A synthetic spoken WAV produced a real Gemini transcript; the interview version and answer count stayed unchanged until submission. The live browser rendered the saved review with no captured console warnings/errors and no horizontal overflow at its observed 552px viewport. Desktop/mobile responsive checks and simulated media/fullscreen checks were previously performed locally; the browser viewport override did not change the hosted browser's actual width. Physical camera/microphone and browser speech-service behavior still need owner device verification.

Checks: frontend lint/build passed; backend lint/typecheck/build and 18 tests passed; nine deterministic AI evaluation cases passed. GitHub Quality checks run 37229146025 passed after making the compiled runtime import lazy. No independent Sonar scan is claimed.

Free Render services sleep after 15 minutes idle and may take about a minute to wake. Public AI limits remain 10 requests/user/day and 30 requests/day globally; these are request limits, not a currency guarantee. Fullscreen interruption tracking cannot prevent help from another device. No paid resources, domain changes, assistant attribution or AI watermark were introduced.
