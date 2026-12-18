# pi-webui-telegram

Drive pi sessions from Telegram. A long-polling bot that talks only to the hub's
HTTP API (`/api/sessions`, `/api/events`, `/s/<id>/api/*`); no public endpoint.

## Run

```bash
export TELEGRAM_BOT_TOKEN=...   # from BotFather
export TELEGRAM_CHAT_ID=...     # your private chat id: the only chat obeyed
pm2 start packages/telegram/ecosystem.config.cjs
# or ad hoc:
node packages/telegram/src/server.js
```

PM2 caches env: after changing the variables, `pm2 delete pi-webui-telegram`
then start again. Run exactly one instance per token (a second poller gets 409).

## Config

- `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` (required).
- `PI_HUB_URL` (default `http://127.0.0.1:8730`).
- `PI_BRIDGE_DIR`: where `telegram-state.json` (selected session) is kept.
- `TELEGRAM_NOTIFY`: `selected` (default) or `all`: which sessions push a
  completion message for turns not started from Telegram (e.g. from the web UI).

## Usage

- Plain text goes to the selected session only (see `*` in `/sessions`); the
  reply is prefixed with `[session name]` when the turn finishes. If the session is already busy, the text is injected as a steer.
- `/sessions` pick a session, `/new [cwd]`, `/status`, `/stop`, `/rename <name>`,
  `/kill` (asks for confirmation).
- `/<name>` that is not a bot command is forwarded to the session when it
  matches a prompt template (`/turbo`), a skill (`/wiki` becomes `/skill:wiki`),
  or a bridge-executable builtin (`/compact [instructions]`, matched by name
  because a deployed bridge's `/api/commands` may not list it; refused while
  busy, never steered); anything else replies `Unknown command`. `/skill:<name> ...`
  goes through as text.
- With exactly one live session and nothing selected, that session is used.

## Tests

`npm test -w pi-webui-telegram`. Pure modules are unit tested (100% line gate in
CI). `test/e2e.test.js` runs the real bot and the real hub against a mock Telegram
API and a stub session bridge (no model, loopback only, isolated bridge dir).
It does not cover `/new`, which makes the hub spawn a real `pi`.

## Security

The bot is a remote shell for your machine. Updates are accepted only when both
the chat id and the sender id equal `TELEGRAM_CHAT_ID`; everything else is
dropped silently. It reaches the hub over localhost; do not expose the hub for it.

## Known limits

- Markdown is converted to Telegram HTML (bold, italic, code, links, quotes;
  headings become bold, tables go in a monospace block). If Telegram rejects a
  chunk it is resent as plain text.
- Progress: tool calls appear in one message per group, edited in place at most
  every 1.5 s (`[run]`/`[ok]`/`[err]`); each assistant text block is sent as it
  completes. Thinking and tool output are not shown.
- If the prompt stream drops mid-turn, the result arrives via the completion
  notification only if the hub's ~2 s busy poll saw the turn.
- A turn finished elsewhere (e.g. the web UI) sends every assistant text reply
  (without tool calls) since the last one delivered, looking at the last 20
  history entries only. Replies written before the bot started are not sent.
