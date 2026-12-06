# JARVIS

A local, always-on AI harness with a command-console interface, real tools, long-term memory, autonomous missions, scheduled tasks and inbound webhooks, timed reminders, MCP servers, and a Telegram bridge — with an audit trail, spend budgets, file checkpoints and one-click backups. Zero npm dependencies — it runs on Node 24+ (22.5+ may need `--experimental-sqlite`) with native `fetch`, `WebSocket`, and `node:sqlite`.

```
  http://127.0.0.1:8787
```

## 1. Start it

```powershell
cd D:\Projects\Jarvis
node server/index.mjs
```

or double-click `start.cmd`. The console prints a **sign-in link** (`http://127.0.0.1:8787/?token=…`). Open it once per browser; it stores a session cookie and redirects to the console. The token lives in `data/api_token.txt` if you ever need it again. Without it the API and UI return 401.

For the British neural voice (`en-GB-RyanNeural`), install the optional TTS dependency:

```powershell
pip install edge-tts
```

Without it, spoken replies fall back to the browser’s installed voices.

Put your model API key in **`secrets/model_key.txt`** (one line, no quotes), or paste it in **Settings → API Key**. The key never goes to the browser after saving; the UI only shows a `stored/missing` flag.

Voice input works in cloud mode or fully locally with Whisper. In cloud mode the default is OpenAI at `https://api.openai.com/v1` with `gpt-4o-mini-transcribe`, which uses **`secrets/transcribe_key.txt`** (or **Settings → Transcription Key**) — your chat key is only reused when both base URLs are identical. You can instead set **Voice → Transcription base URL** to any OpenAI-compatible audio endpoint, such as Groq (`https://api.groq.com/openai/v1` + `whisper-large-v3-turbo`), or a local server. For local Whisper, install it with `python -m pip install faster-whisper`, then select **Voice → Transcription engine → Local Whisper** (details in §5).

Before real work, open **Settings → Sandbox** and choose the folder Jarvis may use. Default is `workspace/` next to the project; point it at a dedicated folder if you want stronger separation, and add only the commands you trust.

Default model is `gpt-4o-mini` at `https://api.openai.com/v1`. Any OpenAI-compatible endpoint works — OpenRouter, DeepSeek, Groq, Together, a local Ollama (`http://localhost:11434/v1`), LM Studio, vLLM. Local endpoints do not need a key. Change base URL and model in Settings or `config/config.json`; the URL may be the API base (`…/v1`) or the full `…/v1/chat/completions` endpoint.

## 2. Talk to it

- Type in the console; **Enter** sends, **Shift+Enter** adds a line.
- **You can interrupt it while it is working.** Send a message; if Jarvis is mid-turn it is queued and injected before its next model step, so it sees your correction and adjusts without losing the work already done. A shell command that is already running must finish or time out first.
- **Stop** aborts the current turn without killing the server. In Telegram, `/stop` does the same.
- Each browser tab has threads; the selector in the top bar switches between them.
- `JARVIS.md` in the project root is injected every turn — put standing rules and facts about you there.

### Attachments, search and edits

- **Attach** a PDF, image, CSV, Excel or video file with the paperclip or drag it onto the chat. Files are capped at 25 MB (videos at 60 MB) and saved under `workspace/uploads/`; the message carries the paths, and Jarvis uses `read_document`, `see_image` or `see_video` when it needs the contents.
- **Search** every thread from the magnifier in the top bar (or **Ctrl/Cmd+K**). Results show the thread, speaker and a snippet; selecting one switches threads and scrolls to that message, even when it is older than the loaded window.
- **Edit** one of your messages inline; saving removes that message and every later one, then resends the edited text. **Regenerate** on a Jarvis reply reruns the preceding prompt after removing that reply and everything after it. Both actions are refused while a turn is running.
- **Inbox** in the rail is the durable home for approvals and questions. Pending requests stay there until you decide, with a count badge; resolved decisions are listed from the audit trail and survive a reload. Telegram still receives the same requests.

## 3. Missions (work while you sleep)

A mission is a persistent goal. With **Autopilot** on (default), Jarvis wakes every `autonomyIntervalSec` (180s), loads the mission and its notes, uses tools, records progress, and goes back to sleep. Missions pause after `maxGoalRuns` wake-ups or three failed runs in a row.

- Deploy from **Missions** or just ask in chat (the agent has `goal_create`).
- Progress and notes appear in the HUD, Missions view, and Telegram.
- Pause / resume / complete / delete from the mission card.
- Wake-ups are serialized with chat: it will not run a mission while answering you, and steering messages are processed first.

### Reminders

Ask naturally: **“Remind me in 30 minutes to stretch”** or **“Every day at 8, remind me to check the deploy.”**

- One-off and recurring reminders appear under **Missions → Reminders**; cancel them there or ask Jarvis. Recurrence is a fixed interval (daily = 24h), not a weekday/calendar rule.
- When one fires, it shows in the HUD, is spoken if **Spoken replies** is on, and is sent to Telegram if the bridge is connected.
- They are notifications, not model turns: they do not consume tokens or start work. Use a mission when you want Jarvis to do something.

### Schedules and webhooks

Use **Automation** to run a prompt at an interval, at a local time, on chosen weekdays, once, or when an external service POSTs to a secret URL. Schedules run even when Autopilot is off; they are explicit tasks, not mission wake-ups.

- Ask in chat ("every weekday at 8, summarize my calendar") or create one in **Automation**.
- Runs are serialized with chat and missions, so they never overlap. A missed run fires once when the server starts again, then resumes its normal cadence.
- Each run has normal tools, memory and sandbox access. The result appears in chat and is sent to Telegram when the bridge is connected.
- **Once** tasks disable themselves after firing; pause, resume and delete any task from its card.
- **Webhook** tasks get a secret URL like `/hook/<48 hex chars>`. POST JSON or plain text (max 64 KB) to it; the body is passed to the model as untrusted data inside a fenced block. Anyone with the URL can trigger work, so treat it as a password. The endpoint is intentionally outside the console login, but the normal Host allowlist still applies.
- The server binds `127.0.0.1` by default. To receive webhooks from the internet, put it behind a tunnel or reverse proxy and add that hostname to `server.allowedHosts`; do not expose it without HTTPS and your own access control.

## 4. Telegram bridge

1. Create a bot with [@BotFather](https://t.me/BotFather) and copy the token.
2. Paste it in **Settings → Telegram** (or write `secrets/telegram_token.txt`) and enable the bridge.
3. The Settings panel shows a pairing code (8 digits, single use, valid for 15 minutes). On your phone send `/pair <code>` to the bot in a private chat.
4. Talk to Jarvis by message. Replies to your last message are steering; `/stop` stops the current turn.

Commands: `/pair <code>`, `/status`, `/goals`, `/goal <text>`, `/reminders`, `/pause`, `/resume`, `/stop`, `/approvals`, `/approve <id>`, `/deny <id>`, `/new`, `/help`. Approval messages offer **Once**, **This session**, **Always** and **Deny**; `/approve <id>` means once. Question messages have option buttons or accept a reply to that message.

You can send images, videos, documents and voice notes to the bot. Files up to 20 MB are saved under `telegram-inbox/` in the configured workspace; images go to `see_image`, videos to `see_video`, and PDF, DOCX, XLSX, PPTX, CSV and text files go to `read_document`. Voice notes are transcribed with the Voice settings, the transcript is sent back for confirmation, then handled as a normal message. Unsupported types are refused with a reply.

Jarvis can send a workspace file back with `send_telegram_file`. JPEG, PNG and WebP images up to 10 MB are sent as photos; other files, or larger images, are sent as documents up to 50 MB. It only does this when you ask.

Every `telegram.updateMinutes` (default 3) Jarvis posts a short progress note while a mission is active. Replies to your messages stay text-only. If `voiceReplies` is on, Jarvis attaches one voice note to a periodic update, no more often than `updateMinutes`, using `edge-tts` with the British `en-GB-RyanNeural` voice:

```powershell
pip install edge-tts
```

Telegram bots cannot place real phone calls. Voice notes are the honest equivalent; Discord is not wired up yet (the token slot exists).

## 5. Voice

Speech is recorded with the browser microphone and sent to the selected speech-to-text engine: a cloud/OpenAI-compatible endpoint (`gpt-4o-mini-transcribe` on OpenAI by default) or a local `faster-whisper` model. The browser’s Web Speech API is not used. Spoken replies use `edge-tts` neural voices when installed, with the browser voice as fallback.

- **Mic** = push to talk. Recording stops after about a second of silence and the transcript is sent as a normal message.
- **Wake word** = continuous listening in that tab. Say “Jarvis, …” or “Jarvis” then your command. The tab must stay open. Each detected phrase is transcribed on the server, so wake listening needs the transcription engine configured.
- **Cloud** = set **Voice → API transcription base URL**, **API model** and **language**. The default endpoint needs a key in **Settings → Transcription Key**; a local OpenAI-compatible endpoint can run without one.
- **Local Whisper** = install with `python -m pip install faster-whisper`, then set **Voice → Transcription engine → Local Whisper** and choose a model: `base.en` is the lightweight default, `small.en` is a good quality/speed tradeoff, and `large-v3` is the most accurate. `.en` models are English-only; use `base`, `small` or `large-v3` for other languages. The first transcription downloads the model to the Hugging Face cache, and later runs are offline. Local mode uses CPU int8 by default; set `JARVIS_WHISPER_DEVICE=cuda` and `JARVIS_WHISPER_COMPUTE=float16` for a CUDA GPU. Loading the model per clip makes wake listening slower than cloud mode.
- **Spoken replies** reads answers aloud (code, commands, tables, URLs and markdown stripped). Only one open Jarvis tab speaks. Toggle any time.
- **Spoken voice** is selectable in Settings, with a test button. `Auto` tries the British `en-GB-RyanNeural` voice first, then the best installed browser voice. You can also pick Sonia, Libby, Guy, Andrew, or Aria.
- Neural playback needs `pip install edge-tts` and an internet connection. Audio is streamed to the browser as it is generated, so it starts before the full clip is ready. If synthesis fails, `Auto` falls back to the browser voice; an explicitly selected neural voice stays silent and shows an error instead of switching to Mark.
- Wake word, voice, and default speaking are configurable in Settings.

## 6. Tools

| Tool | What it does |
| --- | --- |
| `shell` | Runs an allowlisted program inside the workspace; no shell, timeout and abort support |
| `read_file` / `write_file` / `edit_file` / `list_files` / `grep` | Workspace file work |
| `web_fetch` | Fetch a URL and extract readable text |
| `web_search` | DuckDuckGo search results |
| `remember` / `recall` | Long-term memory |
| `goal_create` / `goal_list` / `goal_update` | Missions |
| `remind` / `reminder_list` / `reminder_cancel` | Timed and recurring reminders |
| `automation` | Create, list, pause/resume or delete schedules and webhooks |
| `list_skills` / `use_skill` | Load a skill's full instructions |
| `browser` | Open a real Chrome/Edge window, snapshot, click, type, press game keys, screenshot |
| `desktop` | Windows screen capture and keyboard/mouse control for native games |
| `read_document` | Extract text from PDF, DOCX, XLS/XLSX, PPTX, CSV and text files (legacy `.xls` needs `pip install xlrd`) |
| `see_image` | Analyze screenshots and photos with the configured vision model |
| `see_video` | Analyze video clips (MP4, M4V, MOV, WebM; up to 2 minutes), including a transcript of the audio track |
| `git` | Read-only status, diff, log and show |
| `http_request` | Allowlisted HTTP calls and outbound webhooks |
| `ask_user` | Ask a blocking question in the HUD and Telegram; options or free text |
| `send_telegram` | Message you from a mission |
| `send_telegram_file` | Send a workspace image or document to the paired Telegram chat |
| `mcp__<server>__<tool>` | Any connected MCP tool |

File tools are restricted to the configured workspace. Shell commands are disabled until you add program names to the allowlist in **Settings → Sandbox**.

### Integrations

**Browser.** Jarvis finds Chrome or Edge automatically; set `integrations.browser.path` if it does not. It launches a separate profile under `data/browser-profile`, outside the workspace, so it does not touch your normal browser session and file tools cannot read its cookies. Use `browser` actions `open`, `snapshot`, `click`, `type`, `press`, `screenshot`, `close`. Refs come from the latest snapshot; `click` also takes canvas `x`/`y` coordinates, and `press` sends arrows/WASD/Enter/Space with an optional `hold`. For a browser game, Jarvis can screenshot, inspect the frame with `see_image`, then press or click. Treat it as a real browser: do not enter passwords or pay without confirmation.

**Desktop games (Windows).** The `desktop` tool captures the full virtual screen and sends keyboard/mouse input (including click and drag) to the focused window. The first desktop action asks for approval; choose **This session** to stop prompting on every move. Start the game in windowed or borderless mode, focus it, then screenshot and inspect with `see_image`. Synthetic input can be blocked by anti-cheat, UAC, or elevated games; run Jarvis at the same elevation as the game. Raw-input mouse look may need to be disabled in the game settings. Because Jarvis reasons from a screenshot each step, turn-based and strategy games work best; Minecraft and Skyrim can be walked, looked around, and navigated through menus, but not played frame-perfectly.

**Google Workspace (Gmail, Calendar).** Jarvis talks to the official Google MCP servers, so there is no custom Google API code to maintain. One-time setup:

1. In Google Cloud Console, enable the **Gmail MCP API** (`gmailmcp.googleapis.com`) and **Google Calendar MCP API** (`calendarmcp.googleapis.com`).
2. Create an OAuth client of type **Desktop app**, tick **Use this client for an AI-powered agent**, and save the JSON as `secrets/google_client.json`. While the app is in Testing, add your account as a test user.
3. Run `npm run google-auth`, open the printed URL, and approve access. The refresh token is saved to `secrets/google_token.json`; Jarvis mints short-lived access tokens for both MCP servers from it.

Both servers ship in the default `mcpServers` config, so there is nothing else to wire up. If the account is not connected they report `needs_auth` instead of failing the whole harness. Tool calls fail with an *API has not been used* message until both MCP APIs are enabled; the error carries the exact enable link.

**GitHub.** Save a fine-grained token in `secrets/github_token.txt` (or set `GITHUB_TOKEN`) and restart. Jarvis uses the official GitHub MCP server at `https://api.githubcopilot.com/mcp/`: 43 tools for context, repositories, issues and pull requests. Reads run directly; writes wait for your approval (see section 12).

**HTTP/webhooks.** Add allowed hostnames to `config/config.json`:

```json
"integrations": { "http": { "allowedHosts": ["api.example.com", "*.example.com"] } }
```

Use `http_request` for outbound calls. For a bearer token, save it as `secrets/http_<name>.txt` and call with `auth: "<name>"`; the secret is never returned to the model.

**Documents, images and video.** `read_document` handles DOCX, XLSX, PPTX, CSV, Markdown, HTML and text directly. PDF text extraction uses the built-in fallback; install `pypdf` for better results: `pip install pypdf`. `see_image` sends the image to your configured model, so use a vision-capable model for screenshots and photos. `see_video` sends the clip as inline video to a model that accepts video input (Nemotron 3.5 Super VL does) and separately transcribes the audio track with your Voice transcription settings, so Jarvis can report what is said as well as what is shown. It handles MP4, M4V, MOV and WebM up to 60 MB and 2 minutes, and `start` / `duration` in seconds analyze a section of a longer clip; `audio: false` skips transcription. Clipping, MOV/WebM conversion and audio extraction use `ffmpeg` and `ffprobe` on PATH; without them, plain MP4 still works but audio is not transcribed. A clip with no speech, or one whose transcription fails, is still described visually, with a short `[Audio: …]` note at the end.

## 7. MCP servers

Add servers in **MCP** or edit `config/config.json`:

```json
{
 "mcpServers": {
 "filesystem": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "."], "enabled": true },
 "remote": { "url": "https://example.com/mcp", "headers": {}, "enabled": true }
 }
}
```

Stdio servers are newline-delimited JSON-RPC child processes; HTTP servers use streamable HTTP with session IDs. Tools are exposed as `mcp__name__tool` and appear in the agent's tool list automatically. Use **restart** after changing a server's config.

The defaults include `github` (`Authorization: Bearer ${GITHUB_TOKEN}` plus a toolsets header), `gmail` and `calendar` (both `google: true`). A `${NAME}` value is filled from the environment or `secrets/<name>.txt`, so tokens never sit in the config; a missing token turns that server into `needs_auth` until you supply one. `google: true` servers mint a bearer token from `secrets/google_token.json` on every call.

## 8. Skills

Create `skills/<name>/SKILL.md`:

```markdown
---
name: writing
description: Long-form writing and editing with a clear voice.
---

Steps, rules, examples…
```

Jarvis sees the index every turn and calls `use_skill` to load the body when relevant. Press **Reload skills** after adding one. Two examples are included (`research`, `coding`).

## 9. Memory and context

- Conversations live in SQLite (`data/jarvis.db`).
- When history exceeds `model.compactAfter` messages, Jarvis summarizes older turns and keeps the summary plus recent messages; the token guard trims if needed.
- `remember` stores durable facts, preferences, decisions, and research notes. Relevant memories are retrieved by keyword every turn.
- Use the **Memory** tab to add, search, and forget entries.
- `JARVIS.md` is for stable instructions; memory is for learned facts.

## 10. Audit, spend, checkpoints and backups

**Audit trail.** Every tool call, approval decision and file write is recorded with time, session, mission, actor, status and a short result preview. Secret-looking tool arguments (keys, tokens, passwords, cookies) are redacted. Open **Audit** to inspect the log.

**Spend budgets.** Settings has per-turn and per-mission limits for tokens and estimated cost. `0` means unlimited. Prices are USD per 1M input/output tokens and are only used for local estimates; set them to your provider's rates. When a limit is reached, Jarvis stops before the next model call, posts a visible explanation, and (for a mission) pauses it. **Audit → Spend by call** shows each model request, its prompt/completion tokens and cost, so "why did it spend this?" has an answer.

**Scoped approvals.** Risky actions offer **Once**, **This session**, **Always** or **Deny**. A session grant lasts until the server restarts; an always grant is saved. Grants are scoped narrowly — shell by program (for example `npm`), Google by action, GitHub by method, HTTP by host — not by exact command text. Clear remembered grants from **Settings → Data & Backup**.

**File checkpoints.** `write_file` and `edit_file` snapshot the previous content before writing (up to 2 MB). In **Audit → File checkpoints**, **Diff** shows a compact before/after, and **Undo** restores it. Undo refuses if the file changed after the checkpoint. Shell commands and MCP tools that edit files are not snapshotted.

**Backup, restore, export.** **Settings → Data & Backup** downloads a consistent SQLite backup (WAL checkpointed with `VACUUM INTO`), or a JSON export of sessions, messages, summaries, memories, missions, runs, reminders, automations and non-secret config. Restore accepts a `.db` upload, validates the SQLite header and `PRAGMA integrity_check`, keeps a `.before-restore-*` safety copy, and reloads the database. Restore is refused while a turn or mission is running. The UI downloads are `GET /api/backup` and `GET /api/export`; restore is `POST /api/restore` with `application/octet-stream`.

## 11. Configuration

`config/config.json` is created on first boot and edited from Settings. Important fields:

```json
{
  "model": { "baseUrl": "…", "model": "…", "temperature": 0.6, "maxTokens": 4096, "contextMessages": 40, "compactAfter": 60, "inputPricePerMTok": 0, "outputPricePerMTok": 0 },
  "agent": { "autopilot": true, "autonomyIntervalSec": 180, "maxStepsPerTurn": 30, "maxGoalRuns": 200, "turnTokenBudget": 0, "missionTokenBudget": 0, "turnCostBudget": 0, "missionCostBudget": 0 },
  "telegram": { "enabled": false, "updateMinutes": 3, "voiceReplies": false },
  "voice": { "wakeWord": "jarvis", "autoSpeak": false, "name": "", "transcribeEngine": "api", "transcribeBaseUrl": "https://api.openai.com/v1", "transcribeModel": "gpt-4o-mini-transcribe", "localModel": "base.en", "language": "en" },
  "integrations": {
    "browser": { "path": "", "headless": false, "port": 9222 },
    "http": { "allowedHosts": ["api.example.com"] }
  },
  "safety": {
    "workspace": "D:\\JarvisWork",
    "allowShell": true,
    "allowedCommands": ["node", "npm", "git"],
    "blockSecrets": true
  }
}
```

## 12. Sandbox, permissions & security

**Workspace jail.** Set **Settings → Sandbox → Workspace folder** to the folder Jarvis may use (absolute path is best). File tools resolve every read, write, edit, list and grep inside that folder, including all subfolders. Paths outside it are refused, symlink/junction escapes are checked against the real path, and the project's `secrets/` folder is always blocked. The folder is created if missing. Jarvis can do anything it wants inside it.

**Command allowlist.** Shell starts with no allowed programs. Add names in **Settings → Sandbox → Allowed commands**, one per line:

```text
node
npm
npx
git
python
```

Only the first program name is checked; arguments are passed literally. Commands run **without a shell**, so pipes (`|`), redirection (`>`), `&&`, `$variables`, globbing and built-ins like `cd`/`dir` are not interpreted. That removes a large class of injection bugs, but it also means compound commands must become separate tool calls. Child processes get a cleaned environment: API keys, tokens, and other `JARVIS_*`/secret variables are not passed to them. The working directory is always the workspace.

**Honest boundary.** This is an application-level sandbox, not a Windows security boundary. A program you allow (Node, Python, Git, a compiler) can still read absolute paths outside the workspace, and the model can write code that does so. The allowlist controls *which programs start*, not everything those programs do. For untrusted code, run Jarvis inside a Windows Sandbox, a VM, or under a dedicated Windows account whose ACLs only grant the workspace, and point the workspace there. Only allow programs you trust; a permissive allowlist (especially `cmd`, `powershell`, `node`, or `python`) is effectively full host access.

**Other protections.** The server binds `127.0.0.1` only; do not expose it without authentication. Secrets are read from `secrets/*.txt` and the API returns booleans, never values. MCP servers are separate processes outside this jail and get whatever access you give them. Reviewed code executes with your Windows user's permissions — treat missions like background scripts.

**API lockdown.** Any website you visit can make your browser send requests to `127.0.0.1`, so being bound to localhost is not enough. Every request must carry a `Host` of `127.0.0.1`, `localhost` or `[::1]` plus the port (add other names to `server.allowedHosts`), must not be cross-site (`Origin` / `Sec-Fetch-Site`), must send `application/json` for bodies (except the `application/octet-stream` database restore upload and typed attachment uploads), and must present the session token. The token is generated once, printed as the sign-in link, and kept in an HttpOnly, SameSite=Strict cookie; scripts can send `Authorization: Bearer <token>` or `X-Jarvis-Token`. Only `/api/health` is open. Responses carry a Content-Security-Policy, `nosniff` and no-framing headers. MCP servers added through the API must use a bare program name that is on the command allowlist, and API config changes can no longer set the paired Telegram chat or unknown safety keys.

**Approvals and questions.** Sending email, creating calendar events, GitHub writes, MCP tools that write, and non-GET `http_request` calls are approval-gated. A gated call does not freeze the turn: it becomes a pending request built from the exact tool arguments, shown in the HUD and on Telegram with **Once**, **This session**, **Always** and **Deny** buttons, and Jarvis keeps working on other useful steps meanwhile. When you approve — even hours later, or after a restart — the harness runs the stored call once, records the result in the audit trail, and continues the task with that result. A denied call never runs. `/approve <id>` and `/deny <id>` still work. A `confirm=true` from the model is ignored. `agent.approvalTimeoutSec` defaults to `0`, meaning wait until you decide; set a positive number of seconds to auto-deny unanswered requests instead. Stop denies pending requests immediately, and a call interrupted mid-run by a restart is marked failed rather than left spinning. `safety.approveShell` (on by default) gates every shell command too, with one grant per program rather than per exact command. `ask_user` still blocks (it needs your answer to continue) and posts to the same two places: tap an option, type an answer in the HUD, or reply to the Telegram question message. Set `safety.requireApproval` to `false` only if you want model-only confirmation, which is not recommended.

**Outbound requests.** `web_fetch` refuses loopback, private, link-local and cloud-metadata addresses, validates every redirect hop, checks the address at connect time (so DNS rebinding cannot swap it afterwards) and caps response size. The `browser` tool refuses local and private targets unless `integrations.browser.allowLocal` is `true` (needed to test a dev server). Output from web, email, document, GitHub, HTTP and MCP tools is fenced as untrusted data before the model sees it. That lowers prompt-injection risk but cannot remove it, which is why approvals exist.

**Telegram pairing.** Codes are 8 digits from a cryptographic RNG, single use, and expire after 15 minutes. Five wrong guesses lock pairing for 15 minutes. Pairing only works in a private chat with the bot. Once paired, only the Telegram user who paired can give commands; anything else is ignored and logged in the activity feed, never dropped silently. A chat paired before this change (including a group) keeps working, with a warning that anyone in a group can command Jarvis until you re-pair privately.

**Tests.** `npm test` runs the security tests (SSRF guard, origin/token checks, scoped approvals, checkpoints, budgets, config merge, attachment persistence and cross-thread search).

## 13. Autostart on Windows

Task Scheduler → Create Task → Trigger *At log on* → Action *Start a program* → `D:\Projects\Jarvis\start.cmd`. Set *Start in* to `D:\Projects\Jarvis`. The console window can be minimized; use **Hidden** in Task Scheduler if you prefer. If the window is hidden, read the sign-in token from `data/api_token.txt` and open `http://127.0.0.1:8787/?token=<token>` once per browser.

## 14. Troubleshooting

| Symptom | Fix |
| --- | --- |
| `No model API key` | Put the key in `secrets/model_key.txt` or Settings; local base URLs skip the key. |
| 401/404 from model | Check the base URL (`/v1` or full `/v1/chat/completions`), model name, and key. |
| Telegram `off` | Token missing; save it in Settings and enable the bridge. |
| Telegram `error` | The status tooltip / server log has the Telegram error text. |
| Wake word does nothing | Allow the mic, keep the tab open, turn the wake toggle on, and check the transcription key/endpoint in Settings. |
| `No transcription key` | Save one in **Settings → Transcription Key**, select **Local Whisper**, or point **Voice → API transcription base URL** at a local OpenAI-compatible server. |
| `Local Whisper needs faster-whisper` | Run `python -m pip install faster-whisper` with the same Python that `python` starts. |
| Local model download is slow | The first run downloads the model; later runs use the Hugging Face cache. `base.en` is much smaller than `small.en` or `large-v3`. |
| Transcription API 401/404 | Cloud mode only: check the API base URL, model name and key; the chat provider may not host an audio model. |
| MCP server fails | Run its command manually once (`npx -y …`); check Node is on PATH. |
| MCP tool says *API has not been used* | Enable that Google MCP API with the link in the error, wait a minute, then restart the server. |
| Google MCP says `needs_auth` | Save `secrets/google_client.json`, enable the Gmail and Calendar MCP APIs, then run `npm run google-auth`. |
| Browser will not start | Set `integrations.browser.path` to `chrome.exe` or `msedge.exe`; make sure no other process owns the debug port. |
| Desktop input does nothing | Run the game windowed/borderless, focus it, and run Jarvis at the same elevation; anti-cheat can block synthetic input. |
| `Host … is not allowlisted` | Add the exact host or `*.domain` to `integrations.http.allowedHosts`. |
| PDF text is missing | Scanned PDFs need OCR; install `pypdf` for better text extraction. |
| Port busy | Change `server.port` in config or stop the other process. |
| `Command "x" is not allowed` | Add `x` in **Settings → Sandbox → Allowed commands**. Programs run without a shell, so use separate calls instead of `&&`, pipes or redirection. |
| Workspace rejected | Use an absolute path that is writable, is not a file, and is not inside the project's `secrets/` folder. |

## 15. Layout

```
server/   index.mjs (HTTP + SSE), agent.mjs (loop), llm.mjs, tools.mjs, mcp.mjs,
          automations.mjs (schedules/webhooks), store.mjs (SQLite), telegram.mjs,
          skills.mjs, config.mjs, selfcheck.mjs, transcribe.mjs, whisper-local.py,
 browser.mjs, desktop.mjs, desktop-helper.ps1, google-auth.mjs, google-token.mjs, docs.mjs, docs.py, vision.mjs,
 git.mjs, http.mjs
web/      index.html, style.css, app.js (no build step)
skills/   research, coding
secrets/  model_key.txt, transcribe_key.txt, telegram_token.txt (gitignored)
data/     jarvis.db (gitignored)
workspace/ default sandbox for file and shell tools (gitignored; change in Settings)
```

Self-check: `node server/selfcheck.mjs`.

---

*Not checked: real Telegram delivery, a live model, and actual microphone capture require your accounts/hardware. Local Whisper was exercised with generated audio; everything else is checked locally.*
