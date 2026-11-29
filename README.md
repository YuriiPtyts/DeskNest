# DeskNest

A small desk assistant combining Telegram, Gemini, local Markdown notes,
SQLite, and a Google Calendar display on an ESP32 + SSD1306.

## How it works

![DeskNest application flow](docs/app-flow.png)

See **[the complete function-level flow diagrams](docs/FLOW.md)** for every
named application and firmware function, command routing, and button callbacks.

- `bot.js` receives commands and sends the returned messages to Telegram.
- `bot-messages.js` contains the command menu, welcome text, and help text.
- `note.js` parses note actions, manages files/database metadata and clickable
  selection state, and returns reply objects. It does not call Telegram.
- `fs.js` reads, writes, and deletes `.md` files in `notes/`.
- `gemini.js` sends AI requests and returns raw responses. Calendar requests
  specify JSON schemas instead of relying only on a text prompt.
- `calendar.js` lists, creates, deletes, and edits Google Calendar events, and
  owns calendar JSON parsing, date/time validation, free-gap calculations,
  and calendar selection/input flows.
- `server.js` starts the HTTP endpoint and Telegram polling.
- The ESP32 fetches event JSON over Wi-Fi and draws the countdown on the OLED.

### Readable code layout

`bot.js` is organized as setup/access control → shared reply helpers → basic
commands → note commands → calendar commands → button routing → text routing
→ startup. Commands delegate work and print the results. `executeCommand()`
shares error handling, and `replyText()` shares Telegram message chunking.

`calendar.js` is organized as configuration → display/event creation → guided
creation state → parsing/date calculations → Google reads/deletes/updates →
menu presentation → command/menu transitions. Calendar parsing and calculations
are kept there rather than spread between the bot and AI request code.

## Requirements

- Node.js **22 or newer**; **Node.js 24 LTS** is a good deployment choice.
  The installed `better-sqlite3` version requires Node.js 22+.
- npm and an internet connection for Telegram, Gemini, and Google Calendar.
- A Telegram bot token, a Gemini API key, and Google Calendar OAuth credentials.
- Optional display: a classic ESP32 DevKit and a 128×64 I2C SSD1306.

## Run locally

### 1. Install dependencies

For a new checkout:

```sh
git clone https://github.com/YuriiPtyts/DeskNest.git
cd DeskNest
```

Then, from the **DeskNest project root**, run:

```sh
npm ci
```

Use `npm ci` again after moving the project to the Pi. `node_modules` contains
platform-specific SQLite binaries, so install dependencies on each machine.

### 2. Configure `.env`

For a fresh checkout, copy the placeholder configuration:

```sh
cp .env.example .env
```

If `.env` already exists, edit that file instead. Use these keys:

```dotenv
PORT=3000
TELEGRAM_BOT_TOKEN=YOUR_TELEGRAM_BOT_TOKEN
ALLOWED_TELEGRAM_USER_IDS=123456789,987654321
GEMINI_API_KEY=YOUR_GEMINI_API_KEY
GOOGLE_CLIENT_ID=YOUR_GOOGLE_CLIENT_ID
GOOGLE_CLIENT_SECRET=YOUR_GOOGLE_CLIENT_SECRET
GOOGLE_REFRESH_TOKEN=YOUR_GOOGLE_REFRESH_TOKEN
TZ=Europe/Kyiv
```

Use your own IANA time zone for `TZ`; it controls the calendar's displayed local
time. The firmware uses UTC timestamps to calculate countdowns.

**Telegram:** create a bot with [@BotFather](https://t.me/BotFather) using
`/newbot` and save its token. Private chats work with ordinary text messages.

Set `ALLOWED_TELEGRAM_USER_IDS` to the numeric Telegram user IDs of the people
who may use the bot, separated by commas. Each person can obtain their ID from
[@userinfobot](https://t.me/userinfobot). Use user IDs, not usernames or group
chat IDs. Restart the app after changing the list.

The access middleware runs before all handlers, including commands, ordinary
AI messages, and note-selection callbacks. Unauthorized messages are ignored;
unauthorized button clicks receive an access-denied notice. Missing, empty, or
entirely invalid allowlists block everyone. Allowed users share the app's notes;
the allowlist does not create separate personal note collections. This setting
controls Telegram access; it does not restrict the HTTP `/next` endpoint.

**Gemini:** create a key in [Google AI Studio](https://aistudio.google.com/apikey).
The current code requests `gemini-3.5-flash-lite`. Model access and usage limits
depend on your Google project. To change the model, edit the `MODEL` constant
in `app/gemini.js`.

**Google Calendar:** in Google Cloud, enable the Google Calendar API and create
a **Desktop app** OAuth client. If the consent screen is External/Testing, add
your Google email as a test user. Put the client ID and secret in `.env`.

To obtain a refresh token, stop the app if it is running, then run this on your Mac:

```sh
node app/authorize.mjs
```

Open the printed URL in a browser **on that same machine**, approve calendar
event management and availability access, and add the printed refresh token
to `.env`. The callback uses
`127.0.0.1:3000`, so port 3000 must be available. You can obtain the token on
your Mac and copy the matching OAuth configuration to the Pi afterward.
External apps in Testing normally have seven-day Calendar refresh tokens.
Event creation and Free/Busy require the `calendar.events` and
`calendar.events.freebusy` OAuth scopes in `app/authorize.mjs`. If an existing
token was granted only read access, rerun authorization and replace it.

### 3. Configure the listening address

`app/server.js` currently binds to **`192.168.1.13`**, the original Mac's IP.
Before running on a different host, change the address in `app.listen()`.
For a home server, listening on all local interfaces is convenient:

```js
app.listen(PORT, "0.0.0.0", () => {
  console.log(`DeskNest listening on port ${PORT}`);
});
```

This is a configuration edit to make in `app/server.js`; the README does not
apply it automatically. Clients still use the server's actual LAN address,
such as `http://192.168.1.50:3000/next`, rather than `0.0.0.0`.

### 4. Start the app

From the project root:

```sh
npm start
```

This runs `node app/server.js`, starts Express, and calls
`runBot()`. At startup, `registerBotCommands()` publishes the command menu to
Telegram: type `/` in the bot chat to see the commands and their descriptions.
Send `/help` for detailed usage. Check the HTTP response with:

```sh
curl http://YOUR_SERVER_LAN_IP:3000/next
```

Keep the process running. Press **Ctrl+C** to stop it. Run only one polling
instance for a bot token: stop the Mac instance before starting the Pi instance.

For **Telegram only**, without starting the HTTP/calendar entrypoint:

```sh
node --input-type=module -e 'import { runBot } from "./app/bot.js"; await runBot();'
```

`node app/bot.js` alone only registers handlers; that file exports `runBot()`
instead of calling it at the top level.

## Bot commands

| Command | Result |
| --- | --- |
| `/start` | Welcome message and command shortcuts. |
| `/help` | Detailed command guide. |
| `/status` | Bot process uptime. |
| `/create` | Ask what the note should contain. Send your instructions next, or tap **Back** to cancel. |
| `/create <instructions>` | Ask Gemini to create a Markdown note, save its file, and insert metadata into SQLite. |
| `/read` | Clickable list of note titles. Tap one for plain-text content. |
| `/read <keyword>` | Filter the title list by a case-insensitive substring. |
| `/read id:12` | Read note ID 12 directly. |
| `/delete` | Clickable list; tapping a title deletes its file and database row. |
| `/delete <keyword>` | Filter the deletion list by title. |
| `/delete id:12` | Delete note ID 12 directly. |
| `/add_event` | Ask for event details. Send the description next, or tap **Back** to cancel. |
| `/add_event <description>` | Add an event directly after checking availability. Conflicts return alternative gaps. |
| `/delete_event` | Ask for a day, then show clickable event titles. Tapping an event deletes it. |
| `/delete_event <day>` | Open the deletion list directly for that day. |
| `/change_event` | Ask for a day, select an event, select a field, and describe the change for AI. |
| `/change_event <day>` | Open the event-editing list directly for that day. |
| Ordinary text | Independent Gemini chat response. |

Aliases: `/create_note`, `/read_note`, and `/delete_note`.

Tapping `/create` in Telegram's command menu starts the guided flow; you do not
need to type the command again. Its Back button cancels that prompt and shows
the command shortcuts. Each prompt belongs to its user and chat, expires after
30 minutes, and is cleared after one text message. `/start`, `/read`, `/delete`,
and `/add_event` also leave the creation flow. Sending `/create <instructions>` still
works as a one-message shortcut. Pending prompts are cleared on restart.

For calendar events, include the desired date, time, and duration, for example:
`/add_event Dentist tomorrow at 15:00 for one hour`. A free slot returns
`Completed.`; a conflict returns available gaps without inserting an event.
Tapping `/add_event` starts the same guided flow as note creation: describe the
event in your next message or tap Back to cancel. Include its date, start time,
and duration. Prompts are scoped to the user/chat and expire after 30 minutes.
Starting `/create` switches to note input; starting `/add_event` switches to event
input. `/start`, `/read`, and `/delete` leave either input mode. Old Back buttons
cannot cancel newer prompts. The direct `/add_event <description>` shortcut
remains available.

Calendar AI responses are requested as structured JSON. `calendar.js` parses
and validates that response before any calendar write. If details are missing,
the bot shows the AI's question; reopen `/add_event` with the complete details.
Malformed or empty responses receive a readable error instead of a raw
`JSON.parse()` exception. The same structured-output parsing applies to edits.

### Deleting and changing calendar events

Use `YYYY-MM-DD`, `today`, or `tomorrow` for the day. Calendar day boundaries
use **Europe/Warsaw**, including daylight-saving changes. Examples:

```text
/delete_event 2026-12-01
/change_event tomorrow
```

Both commands list live events from Google, eight per page, with their times
and titles. All-day and overnight events are included, and duplicate titles
have separate selection buttons. Deleting a recurring occurrence removes that
selected occurrence, rather than its entire series. A deletion immediately
removes the selected event and refreshes the list.

For changes, tap an event, then choose **Title**, **Date and time**,
**Description**, or **Location**. Describe the new value in your next message;
Gemini converts it into a JSON patch. Only the selected field is sent to Google.
For example, choose Date and time and send “Move it to Friday at 14:00 for one
hour.” Time changes are checked against other busy events; the selected event
itself and transparent events are excluded from that check.

Back returns from the input prompt to the field menu, from fields to the event
list, and from the list to day selection. Back on the day prompt cancels the
action. Invalid dates/updates can be retried. Menus belong to their user/chat,
expire after 30 minutes, and old buttons cannot act on a newer menu state.
Starting another note or calendar workflow replaces the pending input mode.

Lists contain eight notes per page, with Previous/Next buttons. IDs distinguish
duplicate titles. Selection state expires after 30 minutes of inactivity and
is cleared when the process restarts; reopen `/read` or `/delete` to refresh it.
Notes are stored as Markdown but converted with `toPlainText()` for reading in
Telegram. The saved `.md` file is not rewritten by that conversion.

## Data and files

```text
DeskNest/
├── .env                       # Local credentials
├── app/
│   ├── server.js              # Main startup and GET /next
│   ├── bot.js                 # Telegram handlers and reply rendering
│   ├── bot-messages.js        # Command descriptions, welcome text, help
│   ├── gemini.js              # AI requests
│   ├── note.js                # Notes, metadata, plain text, title selection
│   ├── fs.js                  # Markdown file operations
│   ├── calendar.js            # Calendar parsing, validation, calculations, actions
│   └── authorize.mjs          # One-time OAuth authorization
├── notes/                     # Markdown contents
├── desknest.db                # SQLite note metadata
├── desknest.db-wal             # SQLite write-ahead log while in use
├── desknest.db-shm             # SQLite shared-memory bookkeeping
├── esp32/calendar_display/    # OLED firmware and local secrets.h
└── docs/                      # Flow image and full function diagrams
```

The database is created relative to the **working directory**. Markdown files
are located relative to `app/fs.js`. Starting from the project root keeps them
together. The `notes` table has `id`, `title`, `filename`, and `created_at`.

For a simple offline backup, stop the app, copy `notes/` and `desknest.db`
together with any present `desknest.db-wal` and `desknest.db-shm` files,
then restart it. Keep `.env` and ESP32 `secrets.h` local. There is no Obsidian
API integration yet: notes are normal Markdown files that can be opened or
synchronized with an Obsidian vault.

## ESP32 display

Wire the classic ESP32 DevKit to the I2C OLED:

| SSD1306 | ESP32 |
| --- | --- |
| VCC | 3V3 |
| GND | GND |
| SDA | GPIO 21 |
| SCL | GPIO 22 |

In `esp32/calendar_display/secrets.h`, set your Wi-Fi credentials and:

```cpp
const char* SERVER_URL = "http://YOUR_SERVER_LAN_IP:3000/next";
```

Using an installed Arduino CLI and Espressif's ESP32 board core:

```sh
arduino-cli lib install U8g2 ArduinoJson
arduino-cli board list
arduino-cli compile --fqbn esp32:esp32:esp32 esp32/calendar_display
arduino-cli upload --port YOUR_SERIAL_PORT --fqbn esp32:esp32:esp32 esp32/calendar_display
```

Use ArduinoJson **7** and the board identifier matching your actual hardware.
The commands above target a classic ESP32 Dev Module. Flashing from the Mac
is sufficient; the Pi only needs to run Node.js. The ESP32 polls every 30 seconds
and redraws its countdown every 100 ms, using NTP or the HTTP Date header.

## Raspberry Pi 3 deployment

### Recommended Linux: Raspberry Pi OS Lite (64-bit)

Choose **Raspberry Pi OS Lite (64-bit)** in
[Raspberry Pi Imager](https://www.raspberrypi.com/software/). It is officially
[compatible with the Pi 3B](https://www.raspberrypi.com/software/operating-systems/).
The Lite image omits the desktop, leaving more of the Pi's 1 GB RAM for the app.
64-bit also matches `better-sqlite3`'s Linux ARM64 package support.

Enable SSH and configure a user and network in Imager. Wired Ethernet is a good
choice for an always-on server. AI requests run in Google's cloud; the Pi runs
the bot, HTTP endpoint, SQLite, and file operations.

### Install and start

On the Pi, install basic tools:

```sh
sudo apt update
sudo apt install -y git curl ca-certificates build-essential python3
```

Install Node.js 24 using the ARM64 instructions from
[Node.js](https://nodejs.org/en/download) or
[NodeSource](https://github.com/nodesource/distributions). For example, with
the NodeSource Debian repository:

```sh
curl -fsSL https://deb.nodesource.com/setup_24.x -o /tmp/nodesource_setup.sh
sudo bash /tmp/nodesource_setup.sh
sudo apt install -y nodejs
node --version
node -p 'process.arch'
```

Expect Node.js 24.x and `arm64`. Then transfer this DeskNest directory to the
Pi without `node_modules`, install dependencies with `npm ci`, and configure
`.env` and the listening address as above. Transfer existing notes and the
database while the old app is stopped if you want to retain them.

You can clone [DeskNest](https://github.com/YuriiPtyts/DeskNest) directly on the
Pi. The older `esp32-nodejs-calendar` repository contains the original calendar
project; this repository includes the bot and notes implementation.

Start with `npm start` from the Pi's DeskNest root. Update the ESP32's URL to the
Pi's LAN IP and reflash it. A router DHCP reservation can keep that IP stable.

### Run automatically with systemd

After a successful manual start, stop it and create
`/etc/systemd/system/desknest.service`. Replace `YOUR_USER`, the project path,
and `/usr/bin/node` if `command -v node` reports a different executable:

```ini
[Unit]
Description=DeskNest Telegram and calendar server
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=YOUR_USER
WorkingDirectory=/home/YOUR_USER/DeskNest
ExecStart=/usr/bin/node /home/YOUR_USER/DeskNest/app/server.js
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

`WorkingDirectory` lets dotenv and SQLite find the correct files. Enable it:

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now desknest
sudo systemctl status desknest
journalctl -u desknest -f
```

## Current behavior to know

- **Every `/next` request fetches current Google Calendar data.** The ESP32
  polls every 30 seconds, so deleted/changed/new events appear on the next
  successful poll. Responses use `Cache-Control: no-store`.
- An empty calendar returns JSON `null`; the OLED can show “No upcoming events.”
  Timed events have a local time range. All-day events use the label “All day”
  with numeric midnight boundaries in Warsaw time, including DST changes.
- Google request failures return HTTP 502 rather than a successful empty
  response. The ESP32 keeps its previous event with the OLD/offline indicator
  until a successful response arrives.
- The Telegram and calendar clients need internet access. The HTTP endpoint
  and OLED communicate on the local network.
- Gemini chat requests are independent; conversation memory is not implemented.
- ESP8266/WLED controls, AI file tools, Obsidian synchronization, and general
  file sharing are ideas for later work, not features in the current code.

If port binding fails, check the address in `app/server.js`. If authentication
fails, check `.env` from the project root. Telegram 409 polling errors usually
mean another process is using the same bot token. Gemini 503 errors indicate
temporary model unavailability.

## Tests

```sh
npm test
```

Tests exercise the actual bot handlers with simulated Telegram updates, local
Gemini response fixtures, and isolated data. They cover access control, guided
creation, Back cancellation, per-user/chat drafts, calendar availability,
event creation, date/DST handling, selection menus, deletion, and AI field
updates without contacting Telegram, Gemini, or Google Calendar.
