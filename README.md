# KampusPing WhatsApp gateway

Node service that owns the WhatsApp session for KampusPing (tuition billing reminders) and
exposes a small HTTP API to the backend worker. It is the `GatewayProvider` side of the
backend's `WhatsAppProvider` (`kampusping-backend/app/modules/whatsapp/gateway.py`).

```text
Backend worker ──HTTP (Bearer key)──► gateway (127.0.0.1:8095) ──Baileys──► WhatsApp
Backend API ◄──webhook (HMAC-signed)── gateway: delivery receipts, connection changes
```

> **Warning: unofficial WhatsApp client.** The gateway uses [Baileys](https://github.com/WhiskeySockets/Baileys),
> an unofficial WhatsApp Web library. This violates the WhatsApp terms of service and deviates
> from the BRD recommendation (official Cloud API); see `docs/adr/0002-baileys-whatsapp-gateway.md`
> in the workspace root. The number can be **banned, possibly permanently**, and Baileys can
> break whenever WhatsApp changes its protocol. The Baileys maintainers themselves discourage
> bulk or automated messaging. Use a **dedicated number** (never the main campus number) and keep
> the backend safeguards on: random delay between messages, daily cap, send window, opt-out,
> automatic pause on disconnect or repeated failures.

## Stack and pinned versions

| Package                                 | Version                                   | Why this one                                                                                                                                                                                                                     |
| --------------------------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@whiskeysockets/baileys`               | `6.7.24`                                  | Latest **stable** release (dist-tag `legacy`, 2026-07-29). The `latest` dist-tag points at `7.0.0-rc14`, a release candidate; v7 is not used until it is final. Upgrading means re-reading the typings used in `src/baileys.ts`. |
| `fastify`                               | `5.12.7`                                  | HTTP server (latest).                                                                                                                                                                                                            |
| `pino`                                  | `9.14.0`                                  | Logger; the same major as Baileys and Fastify use, so one copy is installed.                                                                                                                                                     |
| TypeScript / Vitest / ESLint / Prettier | `5.9.3` / `4.1.12` / `10.14.0` / `3.9.10` | Dev tooling. Vitest 4 (not 5) and `@types/node` 20 because the runtime target is Node 20+.                                                                                                                                       |

All versions are exact (no `^`). Notes on Baileys 6.7.24:

- It depends on `libsignal` straight from GitHub (`whiskeysockets/libsignal-node`, pinned to a
  commit in `package-lock.json`). The lockfile records a `git+ssh` URL, but npm downloads public
  GitHub dependencies as an HTTPS tarball, so `npm ci` works without SSH keys (checked) as long as
  github.com is reachable. `libsignal` is **GPL-3.0** licensed.
- WhatsApp Web version (`WA_FETCH_WA_VERSION`): by default the gateway asks GitHub
  (`raw.githubusercontent.com`, `fetchLatestBaileysVersion`, 5 s timeout) once per process for the
  current WhatsApp Web version. Only three positive integers are accepted. An invalid answer is
  ignored with a warning (and asked again on the next connect); a failed fetch uses the version
  bundled with Baileys until the next 405. A 405 close ("Connection Failure": WhatsApp no longer
  accepts the version in use) discards the cached version, so a gateway that runs for weeks asks
  GitHub again before its next attempt (logged as a warning). The trade-off: fetching stays current when
  WhatsApp retires old versions (pairing failing with "Connection Failure", 405), while
  `WA_FETCH_WA_VERSION=false` is reproducible and makes no network call, but the bundled version
  ages until Baileys is updated.

Node **20.19 or newer** (`engines.node`): `.env` loading uses `process.loadEnvFile`, and the lint
tooling (ESLint 10) needs 20.19.

## HTTP API

Every route, unknown routes included, requires `Authorization: Bearer <WA_GATEWAY_API_KEY>`
(constant-time comparison); otherwise `401 {"error":"unauthorized"}`. The server listens on a
loopback address only.

| Route            | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /messages` | Body `{"to":"+628...","text":"...","client_ref":"msg-123"}`. `200 {"provider_message_id":"..."}`; `404 {"error":"not_on_whatsapp"}`; `409 {"error":"client_ref_conflict"}` when the `client_ref` was already used for a different recipient or text (permanent; the backend fails the message visibly); `503 {"error":"disconnected"}` when the session is not connected; `400 {"error":"invalid_request"}` when `to` is not `^\+\d{8,15}$`, `text` is blank or over 4096 characters, `client_ref` is empty or over 100 characters, or the body is not a JSON object; `502 {"error":"send_failed"}` when the session is connected but WhatsApp or Baileys refused this one message (the backend retries this message with back-off and goes on with the others; the log line `send failed` carries `err_detail` with the masked error message and the WhatsApp error code/text); `500 {"error":"internal"}` for anything else unexpected (the backend treats the gateway as unavailable). |
| `GET /status`    | `200 {"state":"connected"\|"connecting"\|"qr"\|"disconnected","qr":<string\|null>}`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `POST /logout`   | Unlinks the device (when connected), moves `WA_AUTH_DIR` aside (`<dir>.old-<epoch ms>`, only the newest copy is kept, deleted automatically after the next stable connection; see "Data on disk") and starts over with an empty folder, so `GET /status` soon shows a new QR. `200 {"status":"ok"}`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

### Exactly-once sending per `client_ref`

The worker retries a send when it did not get (or could not record) an answer. The gateway keeps a
durable store `client_ref -> {provider_message_id, sent_at}` in `WA_DEDUPE_FILE` (JSON, rewritten
atomically: temp file, fsync, rename), retained `WA_DEDUPE_TTL_DAYS` (default and minimum 14) and
pruned on start and hourly.

- A repeated `client_ref` answers `200` with the **original** id and sends nothing, even while
  disconnected.
- Concurrent requests with the same `client_ref` share one attempt (single-flight).
- Only successful sends are recorded; a failed attempt can be retried.
- Each record also stores a fingerprint (sha256 over recipient and text; one-way, neither the
  number nor the text is stored). The same `client_ref` with **different** content is refused with
  `409 client_ref_conflict` instead of being answered with an old id (message ids can repeat after a
  database reset, restore or move). Records from older store files without a fingerprint dedupe by
  `client_ref` only.
- The record is written right after WhatsApp accepted the message and before the answer. If the
  process dies in that window (milliseconds), the ref is lost and a later retry sends again:
  at-least-once in that window, exactly-once otherwise. If the write fails (disk full), the send
  still answers `200` and the ref is remembered in memory until the next restart (logged as an
  error).
- A missing store starts empty. A store that is not valid JSON starts empty with a warning and is
  kept as `<file>.corrupt`. Any other read error (permissions, a directory in its place, I/O
  errors) **stops startup** with a clear message, so a store that is only temporarily unreadable
  is never overwritten with an empty one. Leftover `<file>.*.tmp` files from an interrupted write
  are removed on start, and the folder is fsynced after every rename (where supported).

## Webhook to the backend

`POST <WA_WEBHOOK_URL>` with `Content-Type: application/json` and
`X-Signature: sha256=<lowercase hex HMAC-SHA256 of the exact body bytes, key WA_WEBHOOK_SECRET>`.

```json
{"type":"status","provider_message_id":"3EB0...","state":"delivered"}
{"type":"connection","state":"connected"}
```

`status.state` is `delivered`, `read` or `failed`; `connection.state` is one of the four states of
`GET /status` (sent when it changes, not on every QR refresh).

- **Receipts are delayed.** The backend only knows a `provider_message_id` after its worker
  committed the send, and it answers `202` and drops receipts for unknown ids (it cannot ask for
  them again). So a receipt is sent no earlier than `WA_STATUS_DELAY_MS` (default 2 s) after the
  answer to the send that produced the id. If the same `client_ref` is asked again (the worker lost
  the first answer), the latest receipt is sent once more after the delay.
- **Replays.** If the backend's commit took longer than that delay, the first copy was dropped. So
  every `status` event that was delivered is sent **once more** `WA_STATUS_REPLAY_MS` later
  (default 30 s, `0` turns it off), through the same ordered, signed and retried path. The backend
  ignores stale and duplicate receipts, so replays are harmless. At most 1000 replays wait at a
  time; pending replays are dropped on shutdown.
- **Retries.** Network errors, timeouts (`WA_WEBHOOK_TIMEOUT_MS` per attempt, enforced even if the
  connection hangs) and every non-2xx answer (redirects are not followed) are
  retried `WA_WEBHOOK_RETRIES` times (default 5) with exponential backoff from
  `WA_WEBHOOK_RETRY_BASE_MS` (1 s, 2 s, 4 s, 8 s, 16 s). The same signed bytes are resent.
- **Ordering.** Events of one message are delivered strictly in order (`read` never overtakes
  `delivered`); one message's retries do not hold up the others.
- The queue is **in memory**: events still queued when the process stops are lost, and an event
  that fails every retry is dropped with a warning (no payload logged).

## Configuration

Copy `.env.example` to `.env` (the gateway reads `.env` from its working directory; real
environment variables win). Startup fails with a clear list of problems when something is wrong.

| Variable                     | Default                 | Notes                                                                                                                                                                          |
| ---------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GATEWAY_HOST`               | `127.0.0.1`             | Must be `127.0.0.1`, `::1` or `localhost` unless `GATEWAY_ALLOW_NON_LOOPBACK=true`.                                                                                            |
| `GATEWAY_PORT`               | `8095`                  |                                                                                                                                                                                |
| `GATEWAY_ALLOW_NON_LOOPBACK` | `false`                 | Only for setups where the network is otherwise protected (containers).                                                                                                         |
| `WA_GATEWAY_API_KEY`         | (required)              | At least 16 characters; same value as the backend's `WA_GATEWAY_API_KEY`.                                                                                                      |
| `WA_WEBHOOK_URL`             | (required)              | http(s) URL of the backend webhook, e.g. `http://127.0.0.1:8093/api/v1/webhooks/whatsapp`.                                                                                     |
| `WA_WEBHOOK_SECRET`          | (required)              | At least 16 characters; same value as the backend's `WA_WEBHOOK_SECRET`.                                                                                                       |
| `WA_WEBHOOK_RETRIES`         | `5`                     | Retries after the first attempt (1-10).                                                                                                                                        |
| `WA_WEBHOOK_RETRY_BASE_MS`   | `1000`                  | First retry delay; doubles on every retry.                                                                                                                                     |
| `WA_WEBHOOK_TIMEOUT_MS`      | `10000`                 | Per attempt.                                                                                                                                                                   |
| `WA_STATUS_DELAY_MS`         | `2000`                  | Minimum delay between a send answer and its receipts (500-60000).                                                                                                              |
| `WA_STATUS_REPLAY_MS`        | `30000`                 | One replay of every delivered receipt after this delay; `0` turns replays off (0-600000).                                                                                      |
| `WA_AUTH_DIR`                | `./auth_state`          | Baileys session. Refused at startup when it is a filesystem root, the working directory or a parent of it, the home directory or a parent of it, or contains `WA_DEDUPE_FILE`. |
| `WA_DEDUPE_FILE`             | `./data/sent-refs.json` | `client_ref` store.                                                                                                                                                            |
| `WA_DEDUPE_TTL_DAYS`         | `14`                    | 14-365.                                                                                                                                                                        |
| `LOG_LEVEL`                  | `info`                  | Gateway log level.                                                                                                                                                             |
| `WA_BAILEYS_LOG_LEVEL`       | `warn`                  | Baileys log level: `silent`, `fatal`, `error`, `warn` or `info` (verbose levels log content).                                                                                  |
| `WA_FETCH_WA_VERSION`        | `true`                  | Fetch the current WhatsApp Web version from GitHub once per process; `false` uses the bundled version without any network call.                                                |

Generate secrets with e.g. `openssl rand -hex 32`.

## Pairing (QR code)

1. Start the gateway. With no session in `WA_AUTH_DIR`, the state becomes `qr` and `GET /status`
   returns the pairing string in `qr` (a new one every ~20 s).
2. Show it as a QR code: the backend relays it in `GET /api/v1/whatsapp/status` for the
   KampusPing settings page (WhatsApp section). Without the UI, fetch it on the server itself:
   `curl -s -H "Authorization: Bearer $WA_GATEWAY_API_KEY" http://127.0.0.1:8095/status` and
   render the `qr` string with any QR tool (it is the raw string, not an image).
3. On the dedicated phone: WhatsApp > Linked devices > Link a device, scan the code. The state
   goes `connecting` then `connected` (a restart requested by WhatsApp right after pairing is
   handled automatically).

To switch numbers or re-pair, use the disconnect action in the UI (`POST /logout`).

Reconnecting is deliberately conservative, because rapid repeated logins are what gets a number
banned:

- Ordinary drops reconnect with exponential backoff (2 s, 4 s, 8 s, ... up to 5 min). The backoff
  only starts over after a connection stayed open for 60 s, so a flapping connection keeps
  slowing down.
- `restartRequired` (sent right after pairing) restarts at once, at most 3 times in a row.
- These closes are **terminal**; the gateway stays `disconnected` and logs one warning:
  - logged out (device unlinked on the phone): recover with `POST /logout`, which shows a new QR;
  - connection replaced (another process uses the same session): stop the other process, then
    restart the gateway;
  - forbidden (number restricted or banned): check the phone first.
  - After a terminal close there is no connected socket, so `POST /logout` only resets the
    session locally (it moves the folder aside and shows a new QR); unlink the old device on the
    phone under WhatsApp > Linked devices.
- If moving the folder aside fails during `POST /logout` (the endpoint answers 500), the gateway
  reports `disconnected` and reconnects with the normal backoff using the session still in place.
- **Never run a restored copy of `auth_state/` while production is running** (another host, a
  test machine): both would hold the same session and kick each other off.

## Data on disk: protect and back up

| Path                         | Content                                                                                                            | If lost                                                     |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------- |
| `auth_state/`                | WhatsApp session keys (equivalent to a login)                                                                      | Pair again by QR. If copied, someone else can send as you.  |
| `data/`                      | `client_ref` dedupe store                                                                                          | Retries of recent messages may send duplicates for 14 days. |
| `auth_state.old-<epoch ms>/` | Previous session moved aside by `POST /logout`. **As sensitive as `auth_state/`**: it can still hold a live login. | Nothing (deleted automatically, see below).                 |

- All of them are in `.gitignore` (`*.old-*/` covers any `WA_AUTH_DIR` name); never commit them
  and keep them out of any web root.
- **Old session copy.** `POST /logout` moves the session aside instead of deleting it, and only
  the newest copy is kept. It can hold **valid credentials**: the remote unlink only happens when
  a socket is connected, so after a terminal close (connection replaced, forbidden) or any other
  disconnected state, `POST /logout` unlinks locally only. The gateway deletes every
  `<WA_AUTH_DIR>.old-<digits>` copy automatically once a session has stayed connected for 60 s (the
  same stability window as the reconnect backoff), logging only how many it removed. If the
  gateway never reaches a stable connection, the copy stays: delete it by hand
  (`rm -rf auth_state.old-*`) once the new pairing works, and remove the old device on the phone
  under WhatsApp > Linked devices.
- Owned by the PM2 user, mode `700` (the gateway creates `auth_state/` with `0700` and files
  in `data/` with `0600`): `chmod -R go-rwx auth_state data`.
- Back both up together, encrypted, with the same care as other secrets. **Stop the gateway first**
  (or take an atomic filesystem snapshot): Baileys rewrites key files while it runs, so a file-by-file
  copy of a running gateway can capture an inconsistent set of keys. Restoring `auth_state/` brings
  back the session without a new QR, unless WhatsApp has unlinked the device meanwhile.
- A restored copy must **never run alongside production** (on another host or a test machine):
  both would hold the same session, and the gateway stops for good when its session is taken
  over ("connection replaced").
- Baileys documents `useMultiFileAuthState` (used here) as a reference store rather than one for
  heavy production use; at one number and a few hundred messages a day it is adequate. Keep the
  path configurable (`WA_AUTH_DIR`) on a local disk, not a network share.

## Development

| Task                  | Command                                                     |
| --------------------- | ----------------------------------------------------------- |
| Install               | `npm install`                                               |
| Run (watch)           | `npm run dev` (needs `.env`; listens on `127.0.0.1:8095`)   |
| Test                  | `npm test`                                                  |
| Lint / types / format | `npm run lint`, `npm run typecheck`, `npm run format:check` |
| Quality gate          | `npm run check` (all of the above)                          |
| Build                 | `npm run build` (to `dist/`)                                |
| Start built           | `npm start`                                                 |

For backend development without a phone, set `WA_PROVIDER=fake` in the backend instead of running
the gateway. Only `src/baileys.ts` imports Baileys; everything else is tested with a fake
`WaClient`, a fake `fetch` and a manual clock. A Vitest setup file (`src/test/setup.ts`) blocks the
network in unit tests: the Baileys socket factory and version fetch throw, and `fetch` only
reaches loopback hosts, so a test that forgets its fakes fails instead of contacting WhatsApp or
GitHub. The socket wiring itself can only be verified with a
real phone (manual smoke test before each release that touches the gateway).

## Production (PM2)

The PM2 app is `kampusping-wa-gateway`, **one instance** (a WhatsApp session cannot be shared),
`max_memory_restart: 512M`, listening on `127.0.0.1:8095` only. There is no Nginx site for it.

```bash
cp .env.example .env   # fill in real values (same key/secret as the backend)
bash deploy/deploy-prod.sh   # npm ci, build, (re)start PM2, check that /status answers 401
```

`deploy/ecosystem.prod.config.js` is CommonJS (`deploy/package.json` sets `"type": "commonjs"`
because the project itself is ESM). Stopping the process closes the socket, then gives held receipts and queued
webhooks up to 5 s.

## Privacy

Phone numbers are personal data (UU PDP). Logs never contain message text, full phone numbers
(only the last four digits), the API key or the webhook secret; request bodies are not logged and
errors are logged by type and code only. Baileys' own log lines pass through a filter that masks
phone-like numbers and drops message content, contact names and key material. Inbound messages
are not handled yet (milestone M3) and are never logged.

## License

MIT, see `LICENSE`. Note that Baileys' dependency `libsignal` is GPL-3.0.
