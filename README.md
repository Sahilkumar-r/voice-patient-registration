# Voice AI Agent: Patient Registration

Call a real U.S. phone number and talk to **Riley**, an AI intake coordinator. Riley registers you as a new patient by collecting the standard demographics in a natural conversation, reads everything back for confirmation, and saves the record to a persistent database. The same records are available through a REST API and a live dashboard.

## Submission

| | |
|---|---|
| **Phone number** | **+1 (346) 301-9226** |
| **API base URL** | https://voice-patient-registration-production-86c22635.up.railway.app |
| **Dashboard** | https://voice-patient-registration-production-86c22635.up.railway.app/ (auto-refreshes every 10 s; open it while you call) |
| **Credentials** | None. The API is open for review. All data is fictional. |
| **Seed data** | Jane Doe `(212) 555-0147` and John O'Neil `(312) 555-0199`. Call and give one of these numbers to try the returning-caller flow (DOB: 04/12/1985 and 11/30/1972). |

## Architecture

```
 Caller ──PSTN──▶ Vapi (telephony + Deepgram STT + GPT-4o + TTS)
                     │  tool calls / end-of-call-report (HTTPS webhook)
                     ▼
            ┌──────────────────── Node.js service ────────────────────┐
            │ src/vapi.js       telephony adapter: Vapi payload → tools│
            │ src/api.js        REST adapter: HTTP → service, envelope │
            │ src/patients.js   service layer (the only DB writer)     │
            │ src/validation.js shared validation + normalization      │
            │ src/db.js         SQLite schema with CHECK constraints   │
            │ public/           dashboard (static, calls the REST API) │
            └─────────────────────────┬────────────────────────────────┘
                                      ▼
                         SQLite file on a persistent volume
```

**Separation of concerns.** Vapi handles audio, speech recognition, the LLM turn loop and speech synthesis. The LLM's behaviour comes from [`prompt/system-prompt.md`](prompt/system-prompt.md) and four tool definitions in [`scripts/setup-vapi.js`](scripts/setup-vapi.js). The agent and the REST API share **one service layer and one validator**, so the voice path can never save data the API would reject.

**Agent tools** (all served by `POST /vapi/webhook`):

| Tool | Purpose |
|---|---|
| `check_existing_patient` | Phone lookup for duplicate detection. Returns only name, DOB and id, so the agent can verify identity before changing anything. |
| `validate_fields` | Validates fields mid-call without saving, so the agent can re-prompt for one specific field ("that date is in the future…"). |
| `register_patient` | Creates the patient (POST-equivalent through the service layer). Called only after the caller confirms. |
| `update_patient` | Partial update for a verified returning caller. |
| `endCall` | Vapi built-in tool that hangs up gracefully after the goodbye. |

Each tool returns `{ok, field_errors?, error?}`. The prompt maps these to what the caller hears: success, a re-prompt for a specific field, or an apology on `system_error`. The caller never gets silence.

## Tech stack and why

| Choice | Why |
|---|---|
| **Vapi** | Real phone number, STT, TTS, barge-in and turn-taking out of the box. The spec recommends it as the fastest reliable path, so the time went into the prompt and backend. |
| **GPT-4o** (via Vapi) | Reliable tool calling and good at parsing spoken input ("B as in boy", "April twelfth eighty-five"). Temperature 0.3 keeps extraction consistent. |
| **Deepgram nova-3** | Low-latency, accurate phone-audio STT. |
| **Node 22+ / Express 5** | Small, well-known, async errors handled natively. Express is the only runtime dependency. |
| **SQLite via built-in `node:sqlite`** | Zero-ops, no native module to compile, real constraints. On a mounted volume it survives restarts and redeploys. The spec explicitly allows it. |
| **Railway + volume** | One-click deploy from GitHub, HTTPS, and a persistent disk for the SQLite file. |

## Data model

The schema is in [`src/db.js`](src/db.js) and covers every field from the spec plus `deleted_at` for soft delete. The DB enforces types and constraints as a second line of defense: `CHECK` on lengths, the sex enum, phone `GLOB` (NANP 10-digit), ZIP / ZIP+4, a real ISO date, and an uppercase 2-letter state. Indexes on phone and last name are partial (live rows only). A `calls` table stores each call's transcript and summary, linked to the patient it created or updated.

Normalization happens in [`src/validation.js`](src/validation.js) and is shared by the API and the agent:
- `date_of_birth` accepts `MM/DD/YYYY` (or ISO) and must be a real date, not in the future, and after 1900. It is **stored and returned as ISO `YYYY-MM-DD`**.
- Phone numbers accept any formatting or `+1` and are stored as 10 digits. `state` is uppercased and checked against the 50 states, DC and territories. `zip_code` accepts `12345`, `12345-6789` or `123456789`.
- `sex` is one of `Male | Female | Other | Decline to Answer` (case-insensitive, with aliases like "prefer not to say").
- Unknown fields are rejected (422), so typos like `firstname` aren't silently dropped.

## REST API

Every response uses the envelope `{ "data": ..., "error": null }`. Errors look like `{ "data": null, "error": { "message", "details"? } }`.

| Method | Path | Notes |
|---|---|---|
| GET | `/patients` | Filters: `?last_name=` (case-insensitive), `?date_of_birth=` (MM/DD/YYYY or ISO), `?phone_number=` (any format). Newest first. |
| GET | `/patients/:id` | 404 if missing or soft-deleted. 400 if the id isn't a UUID. |
| POST | `/patients` | 201 with the created record. 422 with per-field `details` on validation failure. |
| PUT | `/patients/:id` | Partial update. Required fields can't be blanked. |
| DELETE | `/patients/:id` | Soft delete (sets `deleted_at`). The record then disappears from reads. |
| GET | `/patients/:id/calls` | Bonus: transcripts and summaries of calls linked to the patient. |
| GET | `/health` | Liveness check. |

Status codes: 200, 201, 400 (malformed JSON or bad UUID), 404, 422 (validation), 500 (logged, never leaked).

```bash
BASE=https://voice-patient-registration-production-86c22635.up.railway.app
curl "$BASE/patients?last_name=doe"
curl -X POST $BASE/patients -H 'Content-Type: application/json' -d '{
  "first_name":"Maria","last_name":"Garcia","date_of_birth":"07/04/1990","sex":"Female",
  "phone_number":"(415) 555-0134","address_line_1":"9 Market St","city":"San Francisco","state":"CA","zip_code":"94103"}'
curl -X PUT $BASE/patients/<id> -H 'Content-Type: application/json' -d '{"city":"Oakland"}'
curl -X DELETE $BASE/patients/<id>
```

## Prompt engineering

The full prompt is [`prompt/system-prompt.md`](prompt/system-prompt.md). HTML comments in that file explain each section and are stripped before upload. Key decisions:

- **Written for the ear.** Short turns, one question or natural group at a time, no lists, numbers spoken the way people say them. The LLM's output is TTS input, so the formatting rules matter.
- **Follows the caller.** There is a suggested order, but out-of-order or bundled answers are accepted and never re-asked. Interruptions are handled by Vapi barge-in plus the instruction "respond to what was just said".
- **Spelling for accuracy.** The agent asks the caller to spell their last name and email, understands "D-A-V-I-S" and "B as in boy", and asks a clarifying question rather than guessing.
- **The server is the source of truth for validity.** The model calls `validate_fields` at natural checkpoints and re-prompts for exactly the field that failed, using the server's wording.
- **Mandatory read-back.** The agent never saves before a clear "yes", and never claims success unless the tool returned `ok: true`.
- **Corrections and start-over.** Explicit rules cover replacing a single value or discarding everything.
- **Optional fields are opt-in.** Insurance, emergency contact and language are offered once, using the spec's wording.
- **Returning callers.** On a phone match the agent offers to update, but verifies DOB silently first and never reads stored data aloud.
- **Context variables.** `{{date}}` and `{{customer.number}}` let the agent judge future dates and offer "is the number you're calling from the best one?".

## Edge cases and resilience

| Scenario | Behaviour |
|---|---|
| Invalid DOB (future, Feb 30) or a 3-digit phone | `validate_fields` returns a per-field error and the agent re-asks only that field. The API returns 422 too. |
| Correction ("it's D-A-V-I-S") | The agent replaces the value and confirms the change briefly. The read-back before saving catches anything missed. |
| Start over mid-call | The agent discards the collected values and starts again from the name. |
| DB write fails | The tool returns `system_error` (tested). The agent apologizes, retries once, then tells the caller nothing was saved and to call back. |
| Caller hangs up / connection drops | Nothing is saved until the caller confirms, so no half-records. Vapi still sends `end-of-call-report`, and the partial transcript and `endedReason` are logged and stored. |
| Silence | `silenceTimeoutSeconds: 30` ends the call. There is a 15-minute call cap. |
| Duplicate phone | Offers to update instead (bonus). A family member sharing a number can still register separately. |
| Spoofed webhook calls | If `VAPI_SECRET` is set, `/vapi/webhook` requires the matching `x-vapi-secret` header. |

## Observability

Structured JSON lines go to stdout: every `tool_call` (args and result), `patient_registered` / `patient_updated` (the final payload), `tool_error`, and `call_ended` (summary and full transcript). Transcripts are also persisted in the `calls` table and shown on the dashboard.

## Running locally

Requires Node ≥ 22.13 (for built-in `node:sqlite`).

```bash
npm install
npm test                 # 5 integration tests: API, validation, agent tools, DB-failure path
npm start                # http://localhost:3000 (dashboard), DB at ./data/patients.db
```

To call it locally, expose the port (`ngrok http 3000`) and run setup with `PUBLIC_URL` set to the ngrok URL.

## Deploying

1. **Railway:** create a new project from this GitHub repo. Add a **Volume** mounted at `/data`, set `DB_PATH=/data/patients.db` and `VAPI_SECRET=<random string>`, then generate a public domain.
2. **Vapi:** create an account (free credit covers testing) and copy the private API key. Then run:
   ```bash
   VAPI_API_KEY=... PUBLIC_URL=https://voice-patient-registration-production-86c22635.up.railway.app VAPI_SECRET=<same string> npm run setup:vapi
   ```
   This creates or updates the assistant (prompt, tools, voice) and a free U.S. number, and prints the number. It is safe to re-run after editing the prompt.

### Environment variables

| Var | Where | Default | Purpose |
|---|---|---|---|
| `PORT` | server | `3000` | HTTP port (Railway sets it) |
| `DB_PATH` | server | `./data/patients.db` | SQLite file. Point it at the persistent volume. |
| `VAPI_SECRET` | server + setup | unset | Shared secret checked on `/vapi/webhook` |
| `SEED` | server | `true` | Set to `false` to skip demo records on an empty DB |
| `VAPI_API_KEY` | setup only | required | Vapi private key |
| `PUBLIC_URL` | setup only | required | Public base URL that Vapi calls |
| `AREA_CODE` | setup only | `415` | Desired area code for the number |

No keys live in source. See `.env.example`.

## Trade-offs and known limitations

- **SQLite, single instance.** Fine for this load, but it can't scale horizontally. Next step would be Postgres (the service layer is the only thing that touches SQL).
- **API has no authentication**, so reviewers can test it without credentials. Production needs auth (API keys or OAuth) and a PHI-grade setup. This is not HIPAA-compliant by design, per the brief.
- **Identity check is DOB-only** before an update. That's reasonable for a demo; a real clinic would verify more.
- **Phone validation is structural** (NANP shape), not a carrier lookup. Addresses are not verified against USPS.
- **Shared phone numbers are not unique.** Duplicate detection offers an update, but a household can register several people.
- **Vendor dependency.** STT and LLM quality, latency and uptime are Vapi's. If Vapi can't reach the webhook, the agent can't save and says so.
- **Logs contain PHI** (the spec asks for the payload to be logged). Production would redact them.

## Next steps

- Appointment scheduling after registration (mock slots) and Spanish support (Deepgram multilingual plus a language-switch rule in the prompt).
- Postgres with migrations, API auth, and rate limiting.
- Scripted voice regression tests (Vapi test suites) covering corrections, interruptions and start-over.
- Address normalization (USPS/Smarty) and redaction of PHI in logs.
