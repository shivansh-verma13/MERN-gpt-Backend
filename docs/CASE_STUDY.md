# Interview Lab: case study

This repository is the API. The [web app repository](https://github.com/shivansh-verma13/MERN-gpt/tree/master) is its partner.

## The problem

The project began as a basic GPT chat app with sign-in. An open-ended chatbot gives a user no clear job to do. Interview Lab gives it one: rehearse for a particular role, using your own experience, and leave knowing what to improve.

## What it does

You give it a target role, level and focus, your résumé or experience, and a job description. It asks three questions, with at most one follow-up, gives feedback after each answer and keeps the round in a private history that you can revisit, delete or download as Markdown.

There are four practice formats: **text**; **audio**, with questions read aloud and recorded answers; **video**, which adds a camera preview; and a **full-screen simulation** that pauses if you leave it. In live Gemini practice, a recording can become a transcript that you edit before submitting.

## Main decisions

- **A short, fixed round.** Three questions and one follow-up give a clear end and keep AI use bounded. The server tracks the round with version numbers and request IDs, so a retry can't save an answer twice.
- **Quotes must be real.** AI replies must match a set shape, and quoted text must appear word for word in the résumé, job description or answer. Otherwise the reply is rejected.
- **Consent and limits before cost.** Nothing goes to the AI without consent. Each account and the whole site have daily request limits, and requests time out without automatic retries.
- **No-AI practice by region.** Google's free Gemini plan doesn't cover apps offered in the EEA, the UK or Switzerland. Visitors there, in some linked territories, or (in production) from an unknown country get template questions and a simple text rubric instead.
- **A trusted proxy.** The browser talks to one address on Netlify, which forwards API calls to Render. The proxy sends the visitor's address and country with a shared secret, and the API ignores those details without it.
- **Limits per visitor.** Because every request arrives through the proxy, the API counts them by the visitor's forwarded address. Failed sign-ins are also limited per email.
- **Media stays minimal.** Video never leaves the device. The app sends audio only when you ask for a transcript, and doesn't store it. Optional live captions use the browser's own speech service.

## How it was checked

Automated tests cover sign-in, access to other people's sessions, the question flow, limits, the proxy, the region rules, storage in a real MongoDB test server and the main screens, with media devices simulated. Fixed evaluation cases check the quote and rubric rules.

On October 5, 2026 the hosted app completed a full round with synthetic data and real Gemini replies, including saved history, export and a transcript of a synthetic spoken recording. That check came before the region rules and per-visitor limits, which so far rest on automated tests. Dated results are in [VERIFICATION.md](VERIFICATION.md).

## Limits

- Feedback is not a check of technical correctness, and not a hiring score. A real quote does not make the advice right, and the no-AI rubric only looks at answer length and wording.
- Simulation events come from the browser. They don't prove cheating and can't detect help from another device.
- Physical cameras and microphones, mobile browser support and the browser's live captions still need testing on real devices.
- One API instance is assumed: per-minute and sign-in counts and in-progress locks live in memory (daily limits are stored in MongoDB).
- No PDF import, password recovery or email verification. There is no automatic clean-up of saved practice data (sign-in sessions do expire).
