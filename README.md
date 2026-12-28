# Interview Lab

Interview Lab is a web app for practising job interviews against your own résumé and a job description. Built by Shivansh Verma.

For example: you paste a résumé that describes a React dashboard and an Express API you built, plus a full-stack job description. The app prepares three questions (technical, systems and behavioral) and may ask one follow-up. After each answer it tells you what to improve, and when it names something you did well it also quotes your own words. It is practice feedback, not a hiring score.

**Live app:** [Interview Lab](https://shivansh-interview-lab.netlify.app/). Create an account with an email and a password of at least 10 characters. The API runs on a free Render service that sleeps when idle, so the first visit can take about a minute.

**No-AI practice:** visitors in the EEA, the UK or Switzerland (and some linked territories), and in production visitors whose country is unknown, get fixed questions and simple feedback, because Google's free Gemini plan doesn't cover apps offered there. The app sends nothing they write or record to an AI.

This repository is the API (Express and MongoDB). Its partner is the [web app repository](https://github.com/shivansh-verma13/MERN-gpt/tree/master). Both use `master`. The original project, a GPT-3.5 chat app, is kept at the tag `gpt-3.5-original`.

Screenshots are in the [web app repository](https://github.com/shivansh-verma13/MERN-gpt/tree/master/docs/screenshots).

## How a practice round works

1. Sign in, then choose a format, target role, experience level and frontend, backend or full-stack focus.
2. Paste your résumé or experience and the job description. A résumé can also be imported from a `.txt` or `.md` file (up to 64 KB and 10,000 characters). There is no PDF import.
3. In live AI practice, give consent before anything is sent to the AI provider.
4. Answer three main questions, with at most one follow-up. There is no countdown.
5. Read the feedback, come back to saved sessions, and download a finished review as Markdown.
6. Delete a session from the history, after confirming.

## Practice formats

- **Text:** type your answers.
- **Audio:** the browser reads each question aloud. You can record up to 2 minutes per answer, and in live Gemini practice turn the clip into a transcript that you edit before submitting. Sending a clip needs its own consent.
- **Video:** audio practice plus a camera preview. You can also record a video of an answer (up to 2 minutes or about 20 MB) and download it. Video stays on your device and is never uploaded.
- **Full-screen simulation:** video practice that needs full screen, camera and microphone. Leaving full screen, hiding the page or losing a device pauses the round, and these events are listed in your review. They come from the browser and are not proof of cheating. There is no eye tracking, face analysis or screen capture.

Opening an audio room asks for the microphone only; video and simulation rooms also ask for the camera. Both are released when you leave. Optional live captions use the browser's own speech recognition, which may send audio to the browser's speech service, including in no-AI practice. These formats need HTTPS or `localhost` and a browser that supports recording; some mobile browsers have no full screen. Raw audio is held only while it is processed and is not stored in the database. The answers you submit and the simulation events are saved.

## Live AI and no-AI practice

With live AI, Gemini writes the questions and feedback. The server checks that replies match an expected shape and that quotes really appear in your résumé, job description or answer. That reduces made-up citations; it does not prove the feedback is technically correct. Google may use content sent on the free plan to improve its products, so remove personal or confidential details.

No-AI practice uses template questions and a simple text rubric that looks at answer length, verification wording and trade-off wording, **not technical correctness**. Transcription is not available in it.

On a live server the country comes from the Netlify proxy. It is trusted only when the proxy and the API hold the same `PROXY_SECRET`. A country that can't be established counts as not allowed, except in local development.

## Limits

| Limit | Value |
| --- | --- |
| Sign-up, sign-in and demo tries, per visitor | 10 a minute |
| Other API requests, per visitor | 100 a minute |
| Failed sign-in tries, per email | 8 in 15 minutes |
| Practice requests, per account (questions, feedback and transcription each use one) | 10 a day by default |
| Live AI requests, all users together | 30 a day by default |
| Saved sessions, per account | 50 |

A visitor is one IP address (one /64 network for IPv6). Request and sign-in counts are held in memory, so a restart clears them. A full spoken round can use 7 to 9 practice requests.

## Architecture

- **Web:** React 18, TypeScript, Vite, plain CSS and Lucide icons.
- **API:** Express 5, TypeScript, MongoDB driver 8 and Zod. A local JSON file replaces MongoDB only in the synthetic demo.
- **AI:** `@google/genai` for Gemini. An OpenAI adapter is optional; it writes questions and feedback but has no audio transcription.
- **Hosting:** Netlify serves the web app and forwards `/api` to the API on Render, which stores data in MongoDB Atlas. Browser cookies stay on one origin.
- **Safety:** scrypt password hashes, hashed session tokens in HTTP-only cookies, origin and CSRF checks on writes, owner-only access to sessions, request IDs that stop a retry from saving an answer twice, timeouts and no automatic AI retries. Request logs don't include résumés or answers.

## Local setup

You need Node.js 22.24 or newer and npm. Clone both repositories (the default branch is `master`).

```sh
# API repository
npm install
cp .env.example .env
npm run dev
# Web repository, in a second terminal
npm install
npm run dev
```

Open `http://localhost:5174` and choose **Explore demo interview**. The example settings run the synthetic demo, which needs no database and no AI key. The web app forwards `/api` to port 5002. Use `localhost` (not `127.0.0.1`), because the API only accepts writes from `APP_ORIGIN`.

## Environment and AI

The web app holds **no provider keys**. Set these in the API's `.env`, and never commit it:

| Variable | Purpose and default |
| --- | --- |
| `PORT`, `APP_ORIGIN` | 5002, and the exact address the browser uses |
| `STORE`, `DEMO_MODE` | `json-demo` and `true` in `.env.example` |
| `DEMO_FILE` | `.data/interview-demo.json` |
| `MONGODB_URL`, `MONGODB_DB` | Needed for real accounts; use a dedicated database (`interview_lab_v1`). MongoDB 4.4 or newer |
| `AI_PROVIDER` | `demo` (default), `gemini` or `openai` |
| `GEMINI_API_KEY`, `GEMINI_MODEL` | Server key; model defaults to `gemini-3.5-flash-lite` |
| `GEMINI_WRITER_MODEL` | Writes the code interviewer's questions, for `npm run code-round` and `npm run accuracy`; defaults to `gemini-3.8-flash` |
| `OPENAI_API_KEY`, `OPENAI_MODEL` | Optional; model defaults to `gpt-4o-mini` |
| `AI_DAILY_LIMIT` | Practice requests per account per day, default 10 |
| `AI_GLOBAL_DAILY_LIMIT` | Live AI requests per day for everyone, default 30 |
| `AI_TIMEOUT_MS` | Default 25000, at most 30000 |
| `PROXY_SECRET` | Long random value shared with the Netlify proxy. It must be the same on Netlify and Render |
| `WEB_DIST` | Optional folder of a built web app to serve, such as `./web` |
| `NODE_ENV` | `production` requires HTTPS for session cookies |

For live Gemini practice, create a key in [Google AI Studio](https://aistudio.google.com/apikey) and set `STORE=mongo`, `DEMO_MODE=false`, `AI_PROVIDER=gemini`, `MONGODB_URL` and `GEMINI_API_KEY`. Demo mode refuses to start with a live provider. Check your account's free-plan terms before turning on billing.

## Checks

```sh
# In both repositories
npm run lint
npm run typecheck
npm test
npm run build
# API repository only
npm run evaluate
```

The evaluations are fixed checks of the validation and rubric rules, not a measure of AI quality. Earlier results, including device and browser checks and their gaps, are dated in [docs/VERIFICATION.md](docs/VERIFICATION.md).

## Deployment

Both the live web app and the API are deployed from `master`. The Netlify site is built from the API repository, which pins the web app commit in `WEB_REF` (`netlify.toml`). **To release, push the web repository, push the API repository, switch Netlify to `master`, then switch Render to `master`**, with the same `PROXY_SECRET` set on both before switching. Steps, settings, rollback and other ways to host are in [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Code map

- **Web:** `src/App.tsx` (navigation and sign-in state), `src/components/` (`Auth`, `PracticeSetup`, `PracticeSession`, `MediaRoom`, `PracticeReview`), `src/api.ts`, `src/useLiveCaptions.ts`, `src/styles.css`.
- **API:** `src/app.ts` (sign-in and middleware), `src/interview-routes.ts` (practice flow), `src/interview.ts` (rules and demo rubric), `src/interview-provider.ts` (AI adapters), `src/visitor.ts` and `src/limits.ts`, `src/store.ts`, `netlify/functions/api.mjs` (proxy), `tests/`.

[Case study](docs/CASE_STUDY.md)

An earlier research-workspace version is kept on the `upgrade/briefcase-v2` branch and documented in `docs/archive-briefcase/`. Older source is under `legacy/` and is not built.
