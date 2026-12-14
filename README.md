# DeskNest

DeskNest is a self-hosted desk assistant with a Telegram interface. Create and
manage Markdown notes, organize Google Calendar events, and chat with Gemini.
Optional hardware adds a calendar OLED and an audio-reactive LED bar.

Run the Node.js server on a computer or a Raspberry Pi. The ESP boards connect
over Wi-Fi and are optional; the system-audio capture helper requires macOS.

## Features

- **Telegram assistant:** AI chat, guided note/event creation, clickable lists,
  editing, deletion, /cancel for pending input, and an allowlist of authorized users.
- **Markdown notes:** local files with a SQLite index; optional two-way
  synchronization with an Obsidian vault using Syncthing.
- **Google Calendar:** conflict-aware scheduling and live upcoming-event data.
- **Expenses:** AI extraction from text, voice, or receipt photos; date-range
  totals and selectable entries to edit or delete.
- **ESP32 OLED:** event titles, countdowns, connection status, and two short
  rabbit animations.
- **ESP8266 audio meter:** a green-to-red LED bar driven by system-audio levels,
  with extra sensitivity to quiet sound and fast peak tracking.
- **Pi health alerts:** a separate worker sends private Telegram warnings to
  every allowlisted user for undervoltage, overheating, service failures, and recovery.

## Guides

- [Quick start](#quick-start)
- [Bot commands](#bot-commands)
- [Notes synchronization](docs/NOTES_SYNC.md)
- [Expense tracking](docs/EXPENSES.md)
- [Calendar OLED](#esp32-display) and [rabbit animation previews](docs/RABBIT_ANIMATION.md)
- [Audio meter setup and tuning](docs/AUDIO_METER.md)
- [Linux / Raspberry Pi deployment](#linux--raspberry-pi-deployment)

## How it works

![DeskNest application flow](docs/app-flow.png)

See **[the complete function-level flow diagrams](docs/FLOW.md)** for every
named application and firmware function, command routing, and button callbacks.

- `bot.js` receives commands and sends the returned messages to Telegram.
- `bot-messages.js` contains the command menu, welcome text, and help text.
- `note.js` parses note actions, manages files/database metadata and clickable
  selection state, indexes external note changes, and returns reply objects.
- `fs.js` reads, writes, and deletes Markdown in the configured notes directory.
- Syncthing can synchronize that Markdown folder with a Mac Obsidian vault;
  DeskNest watches file changes and keeps its local note index current.
- `gemini.js` sends AI requests and returns raw responses. Calendar requests
  specify JSON schemas instead of relying only on a text prompt.
- `calendar.js` lists, creates, deletes, and edits Google Calendar events, and
  owns calendar JSON parsing, date/time validation, free-gap calculations,
  and calendar selection/input flows.
- `server.js` starts the HTTP endpoint and Telegram polling.
- The ESP32 fetches event JSON over Wi-Fi and draws the countdown on the OLED.
- A native Mac helper captures system-audio levels; `/audio-level` serves them
  to the ESP8266 LED-bar firmware without AI calls or database writes.
- `audio.js` validates live meter samples, converts RMS to dB/normalized level,
  and clears stale readings.

## Requirements

- Node.js **22 or newer**; **Node.js 24 LTS** is a good deployment choice.
  The installed `better-sqlite3` version requires Node.js 22+.
- npm and an internet connection for Telegram, Gemini, and Google Calendar.
- A Telegram bot token, a Gemini API key, and Google Calendar OAuth credentials.
- Optional display: a classic ESP32 DevKit and a 128×64 I2C SSD1306.
- Optional audio meter: macOS 13+, an ESP8266 NodeMCU / D1 mini, an addressable
  RGB LED strip, and an appropriate external strip power supply.
- Arduino CLI or Arduino IDE for building and flashing optional firmware.

## Quick start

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

Use `npm ci` again after moving the project to another machine. `node_modules`
contains platform-specific SQLite binaries, so install dependencies on each machine.

### 2. Configure `.env`

For a fresh checkout, copy the placeholder configuration:

```sh
cp .env.example .env
```

If `.env` already exists, edit that file instead. Use these keys:

```dotenv
PORT=3000
HOST=0.0.0.0
TELEGRAM_BOT_TOKEN=YOUR_TELEGRAM_BOT_TOKEN
ALLOWED_TELEGRAM_USER_IDS=123456789,987654321
GEMINI_API_KEY=YOUR_GEMINI_API_KEY
GOOGLE_CLIENT_ID=YOUR_GOOGLE_CLIENT_ID
GOOGLE_CLIENT_SECRET=YOUR_GOOGLE_CLIENT_SECRET
GOOGLE_REFRESH_TOKEN=YOUR_GOOGLE_REFRESH_TOKEN
TZ=UTC
CALENDAR_TIME_ZONE=UTC
EXPENSE_CURRENCY=PLN
EXPENSE_TIME_ZONE=UTC
NOTES_DIRECTORY=notes
AUDIO_INGEST_TOKEN=YOUR_RANDOM_SHARED_AUDIO_TOKEN
AUDIO_FLOOR_DB=-60
AUDIO_CEILING_DB=0
AUDIO_ADAPTIVE=true
AUDIO_ADAPTIVE_RANGE_DB=12
AUDIO_RESPONSE_EXPONENT=0.65
```

Set `CALENDAR_TIME_ZONE` to your IANA timezone, such as `Europe/Warsaw`,
`America/New_York`, or `UTC`. It controls calendar day boundaries, scheduling,
and OLED time labels, including daylight-saving changes. `TZ` controls the
Node process's general local timezone. The firmware uses UTC timestamps for
countdowns. Existing installations without `CALENDAR_TIME_ZONE` retain Warsaw time.

`HOST=0.0.0.0` listens on all network interfaces. Use `127.0.0.1` for access only
from the server itself, or set a specific local interface address. Hardware
clients use `http://YOUR_SERVER_LAN_IP:3000`, not `0.0.0.0`.

Audio settings are only needed for the optional meter. Its default 12 dB
adaptive window follows overall volume slowly, making small changes visible
at both quiet and loud volumes. Silence and stale readings clear the bar.
See [audio setup and tuning](docs/AUDIO_METER.md).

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

To obtain a refresh token, stop the app if it is running, then run this on a
computer with a browser:

```sh
node app/authorize.mjs
```

Open the printed URL in a browser **on that same machine**, approve calendar
event management and availability access, and add the printed refresh token
to `.env`. The callback uses
`127.0.0.1:3000`, so port 3000 must be available. You can obtain the token on
that computer and copy the matching OAuth configuration to your server afterward.
External apps in Testing normally have seven-day Calendar refresh tokens.
Event creation and Free/Busy require the `calendar.events` and
`calendar.events.freebusy` OAuth scopes in `app/authorize.mjs`. If an existing
token was granted only read access, rerun authorization and replace it.

### 3. Start the app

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
instance for a bot token. If systemd manages the server, use
`sudo systemctl restart desknest` rather than launching a second `npm start`.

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
| `/cancel` | Cancel your pending note, event, or expense input in this chat, including queued receipt albums. Does not undo saved data; note/event actions already processing may still finish. |
| `/status` | Bot process uptime. |
| `/create` | Send note instructions as text, a screenshot/photo, or voice, or tap **Back** to cancel. |
| `/create <instructions>` | Ask Gemini to create a Markdown note, save its file, and insert metadata into SQLite. |
| `/read` | Clickable list of note titles. Tap one for plain-text content. |
| `/read <keyword>` | Filter the title list by a case-insensitive substring. |
| `/read id:12` | Read note ID 12 directly. |
| `/delete` | Clickable list; tapping a title deletes its file and database row. |
| `/delete <keyword>` | Filter the deletion list by title. |
| `/delete id:12` | Delete note ID 12 directly. |
| `/sync_notes` | Refresh the local index from synchronized Markdown files. |
| `/add_event` | Send event details as text, a screenshot/photo, or voice, or tap **Back** to cancel. |
| `/add_event <description>` | Add an event directly after checking availability. Conflicts return alternative gaps. |
| `/delete_event` | Ask for a day, then show clickable event titles. Tapping an event deletes it. |
| `/delete_event <day>` | Open the deletion list directly for that day. |
| `/change_event` | Ask for a day, select an event, select a field, and describe the change for AI. |
| `/change_event <day>` | Open the event-editing list directly for that day. |
| `/add_expenses` | Send text, voice, a receipt photo, or an album of up to 10 receipt photos. |
| `/add_expenses <details>` | Extract and save one or more expenses from text. |
| `/expenses <period>` | Show entries and totals by currency for a day, week, month, or inclusive date range. |
| `/delete_expenses <period>` | Choose a saved expense to delete. |
| `/change_expenses <period>` | Choose an expense, then describe its changes. |
| Ordinary text | Independent Gemini chat response. |

Aliases: `/create_note`, `/read_note`, and `/delete_note`.
Expense aliases: `/check_expenses`, `/delete_expense`, and `/change_expense`.

Unknown text commands show help guidance without consuming a draft or reaching
AI. Text commands addressed to another bot are ignored.

For several receipts, send `/add_expenses`, then send the photos together as
one Telegram album (up to 10 images, 20 MB total). The bot parses them together
and saves one batch, with one entry per distinct receipt. Overlapping photos
of the same receipt are combined rather than counted as separate purchases.

For example, `/expenses week` checks this Monday through Sunday;
`/expenses 2026-12-01 2026-12-15` checks any inclusive date range. Expense commands
with no period ask for one. Expenses are scoped to the sending user and chat,
with exact integer money storage and separate totals for each currency.
See [expense tracking](docs/EXPENSES.md) for all formats, media support, and setup.

### Screenshots and voice for notes and events

Send `/create` or `/add_event`, then send a screenshot/photo or Telegram voice
message. Gemini uses the image/audio directly, together with any caption.
Notes become Markdown; events still pass the normal timezone, required-details,
and availability checks before anything is added to Google Calendar.

- Screenshots may be Telegram photos or JPEG, PNG, WebP, or HEIC/HEIF image files.
- Attachments are limited to **10 MB** and kept in memory, not saved as raw media.
- Captions can add instructions, such as a date or duration missing from an image.
- A photo/file caption beginning with `/create`, `/create_note`, or `/add_event`
  starts that flow directly, for example `/add_event Tomorrow, for one hour`.
- Failed downloads and unsupported files leave the prompt open for another try.
  If AI extraction fails or asks for missing event details, reopen the command
  and resend the complete information.
- Back, another creation command, or `/start` can cancel a pending download;
  it cannot feed its attachment into a newer prompt.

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

You can also use `/add_event Focus from now for 30 minutes` or
`/add_event Focus from now until 23:30`. Immediate starts use the server's
actual current instant; explicit end times are preserved, and durations are
calculated from that instant. "One hour from now" remains a future start.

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
use your configured **`CALENDAR_TIME_ZONE`**, including daylight-saving changes. Examples:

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
│   ├── audio.js               # Live loudness samples and normalization
│   ├── database.js            # Shared SQLite connection
│   ├── expense.js             # Expense extraction, storage, ranges, and menus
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
├── esp8266/audio_bar/          # Polling green-to-red loudness bar
├── macos/audio-meter/          # Native Mac system-audio capture helper
├── scripts/                   # Installation, sync, and audio setup helpers
└── docs/                      # Flow image and full function diagrams
```

The database stores note metadata and the expense ledger, and is created
relative to the **working directory**. Markdown files
use `NOTES_DIRECTORY`, defaulting to the project's `notes/` folder. The `notes`
table has `id`, `title`, `filename`, and `created_at`.

For a simple offline backup, stop the app, copy `notes/` and `desknest.db`
together with any present `desknest.db-wal` and `desknest.db-shm` files,
then restart it. Keep `.env` and ESP32 `secrets.h` local. Obsidian uses the
Markdown files directly. Follow **[Notes synchronization](docs/NOTES_SYNC.md)**
for two-way Mac/Pi setup and automatic indexing of external edits, new files,
renames, and deletions. The SQLite database itself is not synchronized.

## ESP32 display

The optional OLED shows upcoming/current calendar events and a countdown.
It also shows two rabbit animations every 30 seconds: the original
pose for five seconds, then cabbage-eating for five seconds. See
the **[animation preview and timing settings](docs/RABBIT_ANIMATION.md)**.

Wire the classic ESP32 DevKit to the I2C OLED:

| SSD1306 | ESP32 |
| --- | --- |
| VCC | 3V3 |
| GND | GND |
| SDA | GPIO 21 |
| SCL | GPIO 22 |

Copy `esp32/calendar_display/secrets.example.h` to
`esp32/calendar_display/secrets.h`, then set your Wi-Fi credentials and:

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
The commands above target a classic ESP32 Dev Module. Flash from a computer
connected to the board over USB; the server only needs to run Node.js.
The ESP32 polls every 30 seconds
and redraws its countdown every 100 ms, using NTP or the HTTP Date header.

## Audio-reactive LED bar

The optional pipeline is:

```text
Mac system audio → RMS/peak samples → Node.js server → ESP8266 → LED strip
```

The recommended [direct mode](docs/DIRECT_AUDIO.md) sends measurements from the
Mac straight to the ESP8266 over a persistent WebSocket, targeting 50 Hz:

```text
Mac system audio → WebSocket → ESP8266 adaptive meter → LED strip
```

The Pi relay above remains supported. Both modes expand small changes using
an adaptive range and follow mostly RMS with a small peak contribution.
Defaults are 50 addressable pixels, D4/GPIO2,
10 ms attack, and 40 ms release; adjust the pixel count and wiring for your
strip. The helper does not send or save audio recordings.

Follow the [complete audio meter guide](docs/AUDIO_METER.md) for recording
permission, shared-token setup, firmware, wiring, and sensitivity controls.

## Linux / Raspberry Pi deployment

### Choose an operating system

Choose **Raspberry Pi OS Lite (64-bit)** in
[Raspberry Pi Imager](https://www.raspberrypi.com/software/). It is officially
[compatible with supported Pi models](https://www.raspberrypi.com/software/operating-systems/).
The Lite image omits the desktop and uses less RAM. Use an OS and Node build
matching your CPU architecture; 64-bit ARM is recommended for supported Pi models.
An existing Linux server also works; the application does not require Pi GPIO.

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

Expect Node.js 24.x and the architecture of your machine (`arm64` on a 64-bit
Pi, or `x64` on many PCs). Clone the repository, run `npm ci`, and configure
`.env` as described above. Transfer existing notes and the
database while the old app is stopped if you want to retain them.

Start with `npm start` from the project root. Point any hardware clients at
the server's LAN address. A router DHCP reservation can keep that address stable.

### Run automatically with systemd

After a successful manual start, stop it with Ctrl+C and run from the project
root as your normal user:

```sh
bash scripts/install-pi-services.sh
```

The installer prompts for sudo, installs Syncthing if needed, and creates
`desknest.service` using your actual project path, user, and Node executable.
It also installs the independent `desknest-health.service` alert worker and
enables these services at boot. `WorkingDirectory` lets dotenv and SQLite
find the correct local files. Shutdown closes the HTTP listener, polling, and
note watcher so restarts do not wait for systemd's stop timeout. Inspect or
restart the installed service with:

```sh
systemctl cat desknest
systemctl status desknest
sudo systemctl restart desknest
journalctl -u desknest -f
```

### Pi health notifications

For an existing installation, add only the health worker without restarting
the bot or changing Syncthing:

```sh
bash scripts/install-pi-health.sh
systemctl status desknest-health
journalctl -u desknest-health -f
```

It uses the existing bot token and sends a private message to **every** user in
`ALLOWED_TELEGRAM_USER_IDS`. Each recipient must have started a chat with the bot
and not blocked it. The first message confirms monitoring has started.
No second Telegram poller is started, so it does not conflict with DeskNest.

Checks include voltage/throttle flags (including brief events latched by the
Pi firmware), CPU temperature, disk space, the DeskNest service and HTTP endpoint,
Telegram connectivity, automatic service restarts, reboot detection, and recent
operational errors. [Health alert details and limitations](docs/PI_HEALTH.md).

**A powerless or disconnected Pi cannot send immediately.** Previously observed
alerts are queued on disk and retried after connectivity returns. A reboot is
reported, but its cause is not guessed. Immediate “Pi offline” notifications
require a separate, always-on external monitor.

## Current behavior to know

- **Every `/next` request fetches current Google Calendar data.** The ESP32
  polls every 30 seconds, so deleted/changed/new events appear on the next
  successful poll. Responses use `Cache-Control: no-store`.
- An empty calendar returns JSON `null`; the OLED can show “No upcoming events.”
  Timed events have a local time range. All-day events use the label “All day”
  with numeric midnight boundaries in the configured calendar timezone,
  including DST changes.
- Google request failures return HTTP 502 rather than a successful empty
  response. The ESP32 keeps its previous event with the OLD/offline indicator
  until a successful response arrives.
- The Telegram and calendar clients need internet access. The HTTP endpoint
  and OLED communicate on the local network.
- Gemini chat requests are independent; conversation memory is not implemented.

If port binding fails, check `HOST` and `PORT` in `.env`. If authentication
fails, check `.env` from the project root. Telegram 409 polling errors usually
mean another process is using the same bot token. Gemini 503 errors indicate
temporary model unavailability; 429 indicates a request/quota limit. The bot
explains these failures without exposing provider details. Wait before retrying;
for notes, events, or expenses, reopen the command and resend the details.

## Tests

```sh
npm test
```

Tests exercise the actual bot handlers with simulated Telegram updates, local
Gemini response fixtures, and isolated data. They cover access control, guided
creation, Back cancellation, per-user/chat drafts, calendar availability,
event creation, date/DST handling, selection menus, deletion, AI field updates,
audio sensitivity, and synchronized note indexing without contacting external APIs.
