# DeskNest function-level flow

These diagrams describe the code currently in `app/` and the ESP32 sketch.
Mermaid diagrams render on GitHub and in Mermaid-compatible Markdown viewers.
The [overview PNG](app-flow.png) can be opened in any image viewer.

## 1. Startup, calendar, and HTTP

```mermaid
flowchart TD
    START["npm start → app/server.js"] --> ENV["Load dotenv and imported modules"]
    ENV --> INIT["note.js: open desknest.db; enable WAL; create notes table"]
    INIT --> KEY["Register SQLite note_title() → normalizeTitle() → lowercase"]
    KEY --> LISTEN["app.listen(PORT, configured LAN IP)"]
    LISTEN --> HTTP["Each GET /next: Cache-Control no-store"]
    LISTEN --> AUDIO["GET /audio-level: current in-memory loudness JSON"]
    LISTEN --> AUDIOPOST["Authenticated POST /audio-level: update meter sample"]
    HTTP --> GET["await calendar.getCalendarData()"]
    GET --> GOOGLE["calendar.events.list(): primary; timeMin=now; limit=1"]
    GOOGLE --> FOUND{"An event was returned?"}
    FOUND -->|"no"| EMPTY["Return null"]
    FOUND -->|"yes"| INTERVAL["eventInterval(): timed or all-day dates"]
    INTERVAL --> TIMES["calendar.formatTime() or All day label"]
    TIMES --> DATA["Return title, startsAt, endsAt, timeLabel, current"]
    GET -->|"request/format error"| ERR["Route logs error and returns HTTP 502 JSON"]
    DATA --> SEND["res.json(data): current event object or JSON null"]
    EMPTY --> SEND
    LISTEN --> RUN["bot.runBot()"]
    RUN --> NOTESYNC["note.startNoteSync(): scan folder + watch changes"]
    NOTESYNC --> MENU["registerBotCommands() → Telegram setMyCommands()"]
    MENU --> POLL["run(bot)"]
    POLL --> TG["Telegram long polling dispatches updates"]
    LISTEN --> FALLBACK["Unmatched request → 404 handler"]
```

Importing `bot.js` registers the handlers but does not start polling. Importing
`note.js` initializes the database. The server and bot start without waiting
for a calendar fetch. Each `/next` request awaits a fresh query; a provider
failure becomes HTTP 502, while an empty calendar is valid JSON null.

## 2. Telegram routing and replies

```mermaid
flowchart TD
    UPDATE["runBot() → Telegram update"] --> ACCESS{"User ID in ALLOWED_TELEGRAM_USER_IDS?"}
    ACCESS -->|"yes"| ROUTE{"Update / command"}
    ACCESS -->|"no: message"| IGNORE["Ignore update"]
    ACCESS -->|"no: callback"| DENIED["answerCallbackQuery(): Access denied"]
    ROUTE -->|"/start"| START["Welcome reply"]
    ROUTE -->|"/help"| HELP["Command guide reply"]
    ROUTE -->|"/status"| STATUS["process.uptime() → reply"]
    ROUTE -->|"/create or /create_note"| CREATE["ctx.match → requirements"]
    CREATE --> INPUT{"Instructions supplied?"}
    INPUT -->|"yes"| DIRECT["cancelNoteCreation(owner)"]
    DIRECT --> GENERATE["bot.createNoteFromInstructions(ctx, requirements)"]
    INPUT -->|"no"| BEGIN["note.beginNoteCreation(owner)"]
    BEGIN --> PROMPT["Return instruction prompt + Back button"]
    PROMPT --> PRINT
    GENERATE --> GEMINI["gemini.makeNoteWithAi(requirements)"]
    GEMINI --> SAVE["note.createNote(response)"]
    SAVE --> CREATED["ctx.reply(): title + pathOfNote"]
    ROUTE -->|"/add_event"| EVENTINPUT{"Description supplied?"}
    EVENTINPUT -->|"no"| EVENTPROMPT["calendar.beginEventCreation(owner)"]
    EVENTPROMPT --> PRINT
    EVENTINPUT -->|"yes"| EVENTGENERATE["bot.addEventFromDescription(ctx, description)"]
    EVENTGENERATE --> EVENT["calendar.addNewEvent(description)"]
    EVENT --> EVENTREPLY["ctx.reply(): Completed, free gaps, or an error"]
    ROUTE -->|"/delete_event"| EVENTDELETE["calendar.deleteEventCommand(input, owner)"]
    ROUTE -->|"/change_event"| EVENTCHANGE["calendar.changeEventCommand(input, owner)"]
    EVENTDELETE --> RESULT
    EVENTCHANGE --> RESULT
    ROUTE -->|"/read or /read_note"| READ["note.readNoteCommand(input, owner)"]
    ROUTE -->|"/delete or /delete_note"| DELETE["note.deleteNoteCommand(input, owner)"]
    ROUTE -->|"/sync_notes"| SYNCCOMMAND["note.syncNotesCommand(): local index refresh"]
    SYNCCOMMAND --> RESULT
    ROUTE -->|"notes: or calendar: button callback"| ACK["ctx.answerCallbackQuery()"]
    ACK --> CALLBACKTYPE{"Callback prefix"}
    CALLBACKTYPE -->|"notes:"| CALLBACK["note.handleNoteCallback(data, owner)"]
    CALLBACKTYPE -->|"calendar:"| EVENTBACK["calendar.handleEventCallback(data, owner)"]
    EVENTBACK --> RESULT
    READ --> RESULT["Return messages and optional edit payload"]
    DELETE --> RESULT
    CALLBACK --> RESULT
    RESULT --> PRINT["bot.printResult(ctx, result)"]
    PRINT --> REPLY["ctx.reply() for each message"]
    PRINT --> EDIT["ctx.editMessageText() for a refreshed picker"]
    READ -.->|"error"| NOTEERR["bot.reportError(ctx, error, fallback) → reply"]
    DELETE -.->|"error"| NOTEERR
    CALLBACK -.->|"error"| NOTEERR
    ROUTE -->|"ordinary text"| MANAGERINPUT["calendar.handleCalendarInput(text, owner)"]
    MANAGERINPUT -->|"calendar day / edit input"| RESULT
    MANAGERINPUT -->|"no pending management input"| PENDING{"pendingNoteCreation(owner)?"}
    PENDING -->|"yes"| NOTEINPUT["createFromMessage(): read text/media, verify token, consume prompt"]
    NOTEINPUT --> GENERATE
    PENDING -->|"no"| PENDINGEVENT{"pendingEventCreation(owner)?"}
    PENDINGEVENT -->|"yes"| MEDIAEVENT["createFromMessage(): read text/media, verify token, consume prompt"]
    MEDIAEVENT --> EVENTGENERATE
    ROUTE -->|"photo, image document, or voice"| MEDIA["Shared readMessageInput() for the active creation prompt"]
    MEDIA --> PENDING
    PENDINGEVENT -->|"no"| CHAT["gemini.askAi(message)"]
    CHAT --> CHUNKS["output_text → chunks of up to 4000 → ctx.reply()"]
    UPDATE -.->|"unhandled handler error"| CATCH["bot.catch() logs the error"]
```

The `ctx` object stays in `bot.js`. Note functions receive strings and ownership
data (`chatId`, `userId`) and return reply data. They do not start polling or
send Telegram messages themselves. `/create` and normal chat have their own
error replies. `executeCommand()` handles command errors through `reportError()`;
`printResult()` and `replyText()` handle message transport and chunking.
The first `bot.use()` middleware checks the sender's numeric user ID before
any command, AI message, or callback handler. An empty allowlist denies everyone.
Guided creation is keyed by `creationKey(owner)` (user + chat). A prompt is
consumed before AI work begins, so only one message is used. `/start`, `/read`,
`/delete`, and `/add_event` cancel a pending creation. A direct `/create <instructions>` also
cancels any older prompt before generating the new note.
Screenshot/photo and voice inputs use the same path as text. Downloads happen
before consuming a creation prompt, with its exact token checked afterward;
failed downloads leave it open and cancelled/replaced downloads cannot create
a note or event. Image documents use their actual supported MIME type. AI
requests carry captions and inline media in a v1 `user_input` content envelope.
Event input is keyed by `eventCreationKey(owner)` and follows the same
begin/consume/cancel pattern. The bot cancels the other input mode when starting
note or event creation. `/start`, `/read`, and `/delete` leave either mode.

## 3. Creating, reading, deleting, and converting notes

```mermaid
flowchart TD
    MAKE["gemini.makeNoteWithAi(message)"] --> API["ai.interactions.create(): request Markdown"]
    API --> CREATE["note.createNote(response)"]
    CREATE --> VALIDATE["Validate response.output_text"]
    VALIDATE --> TITLE["First line → normalizeTitle()"]
    TITLE --> NAME["Generate note-timestamp-UUID.md"]
    NAME --> WRITE["fs.writeNote(filename, Markdown)"]
    WRITE --> INSERT["saveMetadata(): insert or update by filename"]
    INSERT --> CREATED["Return title + pathOfNote"]

    READ["note.readNote(selector)"] --> FIND["findNote(selector)"]
    DEL["note.deleteNote(selector, expectedFilename)"] --> FIND
    FIND -->|"id:123"| ID["SELECT by ID"]
    FIND -->|"title"| TITLEQUERY["normalizeTitle() + Unicode lowercase → SELECT"]
    TITLEQUERY -->|"several matches"| AMBIGUOUS["Throw AMBIGUOUS_TITLE"]
    ID --> FOUND{"Matching row?"}
    TITLEQUERY --> FOUND
    FOUND -->|"no"| NONE["Return null"]
    FOUND -->|"read"| READFILE["fs.readNote(filename)"]
    READFILE --> CONTENT["Return metadata + original Markdown content"]
    FOUND -->|"delete"| EXPECT["Check expected filename, if supplied"]
    EXPECT --> UNLINK["fs.deleteNote(filename)"]
    UNLINK -->|"deleted or already absent"| REMOVE["DELETE row by ID and filename"]
    REMOVE --> DELETED["Return deleted metadata"]
    UNLINK -->|"other file error"| KEEP["Throw error; keep database row"]

    READRESULT["readResult(selector, expectedFilename)"] --> READ
    CONTENT --> EXPECTREAD["Check expected filename for button selections"]
    EXPECTREAD --> PLAIN["toPlainText(Markdown)"]
    PLAIN --> WIKI["Normalize line endings and Obsidian wikilinks"]
    WIKI --> STRIP["removeMarkdown(): headings, emphasis, links, code markers"]
    STRIP --> CLEAN["Normalize blank lines; trim"]
    CLEAN --> CHUNK["Split into ≤4000 UTF-16 units without breaking emoji pairs"]
    CHUNK --> RESULT["Return messages array"]
```

`readNote()` returns the original stored content; `readResult()` converts it for
Telegram. `toPlainText()` never writes back to the file. A Markdown heading
marker is removed from the first line when choosing a new note's title.

## 4. Title lists and clickable buttons

```mermaid
flowchart TD
    COMMAND["readNoteCommand() / deleteNoteCommand()"] --> PARSE{"Explicit id:123?"}
    PARSE -->|"read ID"| DIRECTREAD["readResult()"]
    PARSE -->|"delete ID"| DIRECTDELETE["deleteNote() → textResult()"]
    PARSE -->|"empty input or title filter"| OPEN["openPicker(action, search, owner)"]
    OPEN --> PRUNE["prunePickers(): remove expired / oldest idle lists"]
    PRUNE --> TOKEN["Create random token; save action/filter/owner in Map"]
    TOKEN --> BUILD["buildPicker(token, requestedPage)"]
    BUILD --> LIST["listNotes(search, page)"]
    LIST --> QUERY["Count matching titles; fetch 8 sorted metadata rows"]
    QUERY --> SHORTEN["shorten(): compact title/filter labels"]
    SHORTEN --> BUTTONS["Build title buttons + Previous/Next"]
    BUTTONS --> SNAPSHOT["Save visible ID→filename snapshot"]
    SNAPSHOT --> PAYLOAD["Return text + inline_keyboard"]

    CLICK["handleNoteCallback(data, owner)"] --> BACK{"Creation Back button?"}
    BACK -->|"yes"| CANCEL["cancelNoteCreation(owner, token)"]
    CANCEL --> MENU["Return cancelled prompt edit + command shortcuts"]
    BACK -->|"no"| CHECK["Parse token/action/value; check expiry, owner, busy state"]
    CHECK -->|"invalid / expired / wrong owner / busy"| NOTICE["textResult(): return notice"]
    CHECK -->|"page"| BUILD
    CHECK -->|"read selection"| READ["readResult(id, expectedFilename)"]
    CHECK -->|"delete selection"| DELETE["deleteNote(id, expectedFilename)"]
    DELETE --> MESSAGE["textResult(): deleted / no longer exists"]
    MESSAGE --> REFRESH["buildPicker() clamps page after deletion"]
    REFRESH --> EDIT["Return messages + edit payload"]
    READ --> READRETURN["Return content messages, or refresh a stale list"]
```

State is in memory for 30 minutes of inactivity, with at most 100 picker
sessions. Note contents and metadata remain on disk. Callback data contains a
short random token and an ID/page number, so long or Unicode titles do not
exceed Telegram's 64-byte callback-data limit. Filename snapshots prevent an
old selection from acting on a different note if SQLite reuses a deleted ID.
Creation prompts use a separate bounded map with a 30-minute lifetime. Back
buttons carry their prompt token, so an old button cannot cancel a newer prompt.

## 5. File functions

```mermaid
flowchart TD
    WRITE["fs.writeNote(filename, content)"] --> PATH["getNotePath(filename)"]
    READ["fs.readNote(filename)"] --> PATH
    DELETE["fs.deleteNote(filename)"] --> PATH
    PATH --> VALIDATE["Validate a filename without directory components"]
    VALIDATE --> EXT["Add .md if missing; join with NOTES_DIRECTORY"]
    EXT -->|"write"| MKDIR["mkdir(recursive) → writeFile(UTF-8) → return full path"]
    EXT -->|"read"| CONTENT["readFile(UTF-8) → return text"]
    EXT -->|"delete"| UNLINK["unlink() → resolve after deletion"]
    VALIDATE -.->|"invalid name"| ERROR["Throw error"]
    CONTENT -.->|"missing file"| ENOENT["Throw ENOENT"]
    UNLINK -.->|"missing file"| ENOENT
```

## 6. One-time Google OAuth setup

```mermaid
flowchart TD
    RUN["node app/authorize.mjs"] --> CLIENT["Construct OAuth2 client from .env"]
    CLIENT --> STATE["Generate random state"]
    STATE --> LISTEN["http.createServer(): listen on 127.0.0.1:3000"]
    LISTEN --> URL["auth.generateAuthUrl(): offline + consent + read-only scope"]
    URL --> BROWSER["User opens URL and approves access"]
    BROWSER --> CALLBACK["Local callback handler"]
    CALLBACK --> CHECK["Check /callback path, state, and authorization code"]
    CHECK --> EXCHANGE["auth.getToken(code)"]
    EXCHANGE --> TOKEN["Print refresh token for .env"]
    TOKEN --> CLOSE["Reply to browser; server.close()"]
```

This script has an anonymous HTTP callback and listener callback, rather than
exported application functions. It runs separately from the normal server.

## 7. ESP32 firmware functions

```mermaid
flowchart TD
    SETUP["setup()"] --> HARDWARE["Initialize Serial, I2C, OLED"]
    HARDWARE --> FIRST["drawDisplay(): initial waiting screen"]
    FIRST --> WIFI["Start Wi-Fi + configTime() for NTP"]
    WIFI --> LOOP["loop()"]
    LOOP --> TIMER["RabbitAnimation.update(millis())"]
    TIMER -->|"10-second sequence every 30 seconds"| RABBIT["drawRabbitAnimation(): 5 s pose, then 5 s cabbage-eating"]
    RABBIT --> OLED
    LOOP -->|"when not animating; first connection / every 30 s"| FETCH["fetchNextEvent()"]
    FETCH --> HTTP["HTTP GET /next + deserializeJson()"]
    HTTP --> VALIDATE["Validate 64-bit start/end timestamps"]
    VALIDATE --> WRAP["wrapTitle() on title changes"]
    VALIDATE --> CLOCK["useServerClock(HTTP Date)"]
    CLOCK --> READY["clockReady()"]
    READY -->|"clock not ready"| SET["Parse Date; settimeofday()"]
    WRAP --> CACHE["Cache event data locally"]
    CLOCK --> CACHE
    LOOP -->|"every 100 ms when not animating"| DRAW["drawDisplay()"]
    DRAW --> NOW["nowMilliseconds()"]
    DRAW --> CHECK["clockReady()"]
    DRAW --> DURATION["formatDuration(): time until start / time left"]
    DRAW --> HEADER["drawHeader(): NEXT / NOW / DONE / OLD"]
    DRAW -->|"waiting / empty"| ICON["drawCalendarIcon()"]
    DRAW --> CONTENT["Draw title pages, time range, connection dot, progress"]
    CONTENT --> OLED["sendBuffer() → SSD1306"]
    CACHE -.-> DRAW
```

## 8. Creating a calendar event

```mermaid
flowchart TD
    COMMAND["/add_event"] --> INPUT{"Description supplied?"}
    INPUT -->|"no"| BEGIN["beginEventCreation(owner): save token + prompt + Back"]
    BEGIN --> NEXT["Next text/media → createFromMessage(): verify and consume creation token"]
    NEXT --> GENERATOR["bot.addEventFromDescription(ctx, description)"]
    INPUT -->|"yes"| GENERATOR
    BEGIN --> BACK["Back callback → handleEventCallback()"]
    BACK --> CANCEL["cancelEventCreation(owner, token) → return menu edit"]
    GENERATOR --> ADD["calendar.addNewEvent(message)"]
    ADD --> GENERATE["gemini.createNewCalendarEvent(message)"]
    GENERATE --> JSON["calendar.parseGeneratedEvent() → parseCalendarJson(): decode and validate structured JSON"]
    JSON --> DATES["Read requestBody.start/end.dateTime; validate times"]
    DATES --> QUERY["checkFreeBusyTime(start day, end day)"]
    QUERY --> API["calendar.freebusy.query()"]
    API --> GAPS["calculateFreeGaps(): sort/merge busy intervals; addGap() builds gaps"]
    GAPS --> FITS{"checkGap(start, end, free)?"}
    FITS -->|"yes"| INSERT["calendar.events.insert(parameters)"]
    INSERT --> DONE["Return Completed."]
    FITS -->|"no"| FORMAT["parseGaps(free)"]
    FORMAT --> ALTERNATIVES["Return available ranges or no-free-gaps message"]
    DONE --> REPLY["bot.js sends returned text in chunks"]
    ALTERNATIVES --> REPLY
    ADD -.->|"failure"| ERROR["Rethrow; bot command sends a failure reply"]
```

`getCalendarContext()` supplies local date/time, timezone, and an explicitly
labeled UTC timestamp to Gemini. `gemini.js` defines the response schema and
returns the raw response;
all decoding and validation happen in `calendar.js`. `parseCalendarJson()`
handles empty/prose/invalid responses and optional clarification questions.
`parseGeneratedEvent()` builds validated Google insert parameters. Creation
responses classify timing as `scheduled`, `now_until`, or `now_for`, with an
explicit `durationMinutes` when requested. Immediate starts use the server's
UTC instant, not an AI-converted clock reading. `now_until` preserves the end
deadline; `now_for` computes the end from the requested elapsed duration.
Timing metadata is not sent to Google Calendar. The availability query spans
whole local days with exclusive next-midnight ends,
including DST changes, through `eventDayRange()`. Gap
formatting uses `CALENDAR_TIME_ZONE`. The operation returns a string for the bot to
send. The ESP32 picks up changes through the next fresh `/next` request.

## 9. Day-based deletion and AI field editing

```mermaid
flowchart TD
    COMMAND["/delete_event or /change_event with optional day"] --> OPEN["deleteEventCommand() / changeEventCommand() → openEventManager()"]
    OPEN --> DAY{"Day supplied?"}
    DAY -->|"no / invalid"| PROMPT["buildEventDayPrompt()"]
    PROMPT --> INPUT["handleCalendarInput(): parse the next message"]
    DAY -->|"yes"| LIST["listEventsForDay()"]
    INPUT --> LIST
    LIST --> RANGE["parseCalendarDay() → calendarDayRange() → zonedDayStart()"]
    RANGE --> GOOGLE["fetchCalendarEvents(): events.list(), including API pagination"]
    GOOGLE --> MENU["buildEventList(): title/time buttons + UI pagination"]
    MENU --> CLICK["handleEventCallback() → handleEventManagerCallback()"]
    CLICK --> CHECK["Validate owner, expiry, menu version, and selected index"]
    CHECK -->|"delete"| DELETE["deleteCalendarEvent(id) → events.delete()"]
    DELETE --> REFRESH["Remove cached item; return reply + updated menu"]
    CHECK -->|"change"| CURRENT["events.get(id) → buildEventFields()"]
    CURRENT --> FIELD["Select title / time / description / location"]
    FIELD --> ASK["buildEventChangePrompt()"]
    ASK --> TEXT["handleCalendarInput(): new instructions"]
    TEXT --> UPDATE["changeCalendarEvent(id, field, description)"]
    UPDATE --> AI["gemini.createCalendarEventPatch(): request structured response"]
    AI --> PARSE["calendar.parseCalendarJson(): decode JSON or clarification"]
    PARSE --> VALIDATE["validateEventPatch(): retain only the selected field"]
    VALIDATE -->|"time changed"| BUSY["eventInterval() + fetchCalendarEvents(): exclude current event / transparent events"]
    BUSY -->|"conflict"| RETRY["Return retry prompt with Back"]
    BUSY -->|"free"| PATCH["events.patch(), with If-Match when an ETag exists"]
    VALIDATE -->|"other field"| PATCH
    PATCH --> RESULT["Return success + updated field menu or event list"]
```

Day queries cover local midnight to the next local midnight, so a DST day can
be 23 or 25 hours. Lists include overlapping, all-day, and expanded recurring
occurrences. Short callback data references an owner-bound session, version,
and index; raw Google event IDs and free-form titles stay out of callbacks.
API pagination and the eight-row Telegram pages are handled independently.
`storeEventPrompt()` bounds and expires the shared calendar input sessions;
only creation-kind sessions are consumed by `consumeEventCreation()`.

## 10. Synchronization with the Mac Obsidian vault

```mermaid
flowchart TD
    PI["Pi Markdown folder"] <-->|"Syncthing send & receive"| MAC["Mac DeskNest Notes vault"]
    MAC <-->|"Edit/create/rename/delete files"| OBSIDIAN["Obsidian"]
    START["runBot()"] --> WATCH["startNoteSync()"]
    WATCH --> INITIAL["syncNotes(): initial reconciliation"]
    WATCH --> NATIVE["Native directory watcher + minute fallback"]
    PI --> NATIVE
    NATIVE --> DEBOUNCE["scheduleNoteSync(): coalesce bursts"]
    DEBOUNCE --> SYNC["syncNotes(): serialize/coalesce scans"]
    INITIAL --> SCAN["scanSyncedNotes()"]
    SYNC --> SCAN
    SCAN --> FILES["listNoteFiles(): top-level Markdown files"]
    FILES --> TITLES["syncedNoteTitle(): heading / filename"]
    TITLES --> DB["saveMetadata(): update local SQLite"]
    SCAN --> MISSING["Recheck missing files; remove stale rows"]
    DB --> BOT["/read and /delete see the latest local metadata"]
    MANUAL["/sync_notes"] --> FORCE["syncNotesCommand() → syncNotes(force)"]
    FORCE --> SCAN
```

Only files are synchronized between devices. The database remains local.
File fingerprints avoid rereading unchanged notes. Scans take a metadata
snapshot before awaiting file operations so concurrent creations are not
mistaken for deletions. `stopNoteSync()` releases watcher/timer resources.
See [NOTES_SYNC.md](NOTES_SYNC.md) for pairing and deployment.

## 11. Live audio meter and ESP8266 LED bar

```mermaid
flowchart TD
    MAC["Mac AudioMeterMain.main() → AudioMeterApp"] --> CAPTURE["startCapture(): ScreenCaptureKit audio output"]
    CAPTURE --> SAMPLES["AudioAccumulator.stream(): sum squares + peak"]
    SAMPLES --> RMS["takeSample(): RMS/peak numbers"]
    RMS --> POST["publishLevel(): POST /audio-level, up to 50 Hz"]
    RMS --> SOCKET["directConnection(): persistent WebSocket, up to 50 Hz"]
    SOCKET --> DIRECT["ESP handleDirectAudio(): token-checked raw RMS/peak"]
    DIRECT --> ADAPT["DirectAudioMeter: local adaptive normalization"]
    ADAPT --> DRAW
    POST --> AUTH["isAudioAuthorized(): bearer token check"]
    AUTH --> RECORD["recordAudioLevel() → meter.update()"]
    RECORD --> MEMORY["Store one validated sample in memory"]
    ESP["ESP8266 loop()"] --> GET["pollAudioLevel(): GET /audio-level"]
    GET --> READ["getAudioLevel() → meter.snapshot()"]
    MEMORY --> READ
    READ --> NORMALIZE["RMS/peak → dBFS → adaptive 12 dB window; stale input becomes zero"]
    NORMALIZE --> JSON["Return available + level + RMS/peak + sample age"]
    JSON --> PARSE["ArduinoJson validates the response"]
    PARSE --> DRAW["drawAudioBar(): 90% RMS / 10% peak, 10 ms attack / 40 ms release"]
    DRAW --> LEDS["Light pixels up to the level: green bottom → yellow → red top"]
```

Only numeric levels leave the Mac. JSON GET handling has no database or AI
work. The Pi expires samples after two seconds; firmware fades to black on
unavailable data, invalid JSON, Wi-Fi loss, or HTTP failures. See
[AUDIO_METER.md](AUDIO_METER.md) for permissions, configuration, and wiring.
For direct mode, `receiveDirectStatus()` reads ESP-side rate telemetry and
`closeDirectConnection()` schedules reconnects. `directSnapshot()` exposes
the embedded meter's diagnostics. The ESP's `handleDirectAudio()` validates
samples and `DirectAudioMeter.update()` performs normalization; it supplies
`available()`, `age()`, `level()`, `peakLevel()`, `db()`, `rangeCeiling()`, and
`rangeFloor()`. See [DIRECT_AUDIO.md](DIRECT_AUDIO.md) for setup.

## 12. Expense intake, reporting, and editing

```mermaid
flowchart TD
    COMMAND["/add_expenses"] --> PROMPT["beginExpenseCreation(): owner-scoped prompt + Back"]
    PROMPT --> INPUT["Text, voice, or receipt photo"]
    PROMPT --> ALBUM["Album updates → queueExpenseAlbum(): scoped collection + replay checks"]
    ALBUM --> BATCH["processExpenseAlbum(): ordered captions + up to 10 images / 20 MB"]
    BATCH --> ROUTE
    INPUT --> BOT["readMessageInput(): bounded Telegram download into memory"]
    BOT --> ROUTE["addExpensesFromMessage() → handleExpenseInput()"]
    ROUTE --> AI["extractExpenses(): multimodal JSON schema"]
    AI --> VALIDATE["parseExpenseJson() + validatedExpense(): exact money/date/currency"]
    VALIDATE --> SAVE["addExpenses(): transactional batch + source-message deduplication"]
    SAVE --> DB["Shared SQLite: expenses table, user + chat scope"]
    REPORT["/expenses PERIOD"] --> RANGE["parseExpenseRange() → listExpenses()"]
    DB --> RANGE
    RANGE --> TOTAL["Per-currency totals + paginated entries"]
    MANAGE["/delete_expenses or /change_expenses"] --> MENU["expensesCommand() → handleExpenseCallback()"]
    MENU --> DELETE["deleteExpense(): owner/version checked"]
    MENU --> EDIT["extractExpenseChanges() → changeExpense(): validated patch"]
    DELETE --> DB
    EDIT --> DB
```

`app/database.js` owns the shared WAL-mode SQLite connection. Notes and expenses
use the same database while financial rows remain scoped to user and chat.
Attachment bytes are transient; only normalized fields and source metadata are
saved. Pending input tokens and record versions prevent cancelled or stale
requests from writing over newer state. See [EXPENSES.md](EXPENSES.md).

## Function inventory

### `app/server.js`

Top-level startup, an anonymous `/next` handler, an anonymous 404 handler, and
the `app.listen()` callback. `shutdown()` closes HTTP and calls `stopBot()` on
SIGINT/SIGTERM, including systemd restart, so the server does not keep the
process alive after Telegram polling stops.

### `app/bot.js`

| Function / handler | Responsibility |
| --- | --- |
| `registerBotCommands()` | Publish command descriptions for Telegram's slash-command menu. |
| `runBot()` | Start note indexing/watching, register the menu, and start the Telegram runner. |
| `stopBot()` | Abort startup, stop Telegram polling, and release note watchers/timers. |
| `authorizeUser()` | Enforce the allowlist before any handlers run. |
| `ownerOf()` | Extract sender/chat identifiers for notes, calendar, and expenses. |
| `cancelPendingInput()` | Leave note, calendar, and expense input modes. |
| `replyText()` | Send long text in Unicode-safe Telegram-sized chunks. |
| `printResult()` | Send a string or returned messages and optional picker edit. |
| `reportError()` | Convert module errors, missing details, and permissions into readable replies. |
| `executeCommand()` | Run a command action, print its result, and handle its errors. |
| `createNoteFromInstructions()` | Generate Markdown, save the note, and reply with its title/path. |
| `addEventFromDescription()` | Call event creation and send its success/conflict response. |
| `hasMessageAttachment()` | Detect voice, photo, and document input without consuming a creation prompt. |
| `readMessageInput()` | Normalize text/captions and download bounded voice/photo/image-file bytes without leaking Telegram URLs; shared by expenses, notes, and events. |
| `createFromMessage()` | Capture note/event prompt identity, download input, consume only that prompt, and route multimodal content to creation. |
| `addExpensesFromMessage()` | Capture the input token and route normalized media/text into the expense workflow. |
| `queueExpenseAlbum()` | Collect Telegram album members by user/chat/group, deduplicate updates, settle a short quiet period, and warn on late members. |
| `closeExpenseAlbum()` | Release the collection timer and retain a bounded short-lived replay marker. |
| `cancelExpenseAlbums()` | Cancel a user's pending album collection without affecting other owners. |
| `processExpenseAlbum()` | Download ordered receipt images, enforce a total-size cap, retain captions, and submit one token-checked batch. |
| First `bot.use()` middleware | Enforce the Telegram user allowlist before routing any updates. |
| `/start`, `/help`, `/status` handlers | Welcome, command guide, uptime. |
| `/create` handler | Start a guided prompt or generate a note from supplied instructions. |
| `/add_event` handler | Start guided event input or process a directly supplied description. |
| `/delete_event`, `/change_event` handlers | Call calendar functions and render their returned lists/prompts. |
| `/read`, `/delete` handlers | Call note command functions and print their results. |
| `/sync_notes` handler | Refresh metadata from the local synchronized folder. |
| `/add_expenses` handler | Open a multimodal prompt or save directly supplied text. |
| `/expenses`, `/delete_expenses`, `/change_expenses` handlers | Open period prompts and scoped entry menus. |
| `callback_query` handler | Acknowledge a click; delegate to note, event, or expense callbacks. |
| `message` handler | Route expense media/text, calendar inputs, note/event creation, or general chat. |
| `bot.catch()` callback | Log unhandled bot errors. |

### `app/gemini.js`

| Function | Responsibility |
| --- | --- |
| `askAi()` | Request a plain-text chat answer. |
| `makeNoteWithAi()` | Request Markdown from text instructions, screenshots/photos, and voice messages. |
| `messageContent()` | Preserve string input for text and use a v1 user-input content envelope for image/audio plus captions. |
| `createNewCalendarEvent()` | Request schema-constrained event JSON and return the raw response. |
| `createCalendarEventPatch()` | Request schema-constrained data for one field and return the raw response. |
| `jsonResponseFormat()` | Build the Interactions API's JSON-schema response format. |
| `timedBoundarySchema()` | Describe a timed start/end object in the AI response contract. |
| `expenseContent()` | Combine an extraction prompt, caption/text, and inline image/audio content. |
| `extractExpenses()` | Request schema-constrained expense rows from text, voice, or a receipt. |
| `extractExpenseChanges()` | Request only the fields to change in an existing expense. |

### `app/bot-messages.js`

Constants only: `COMMANDS`, `WELCOME_TEXT`, and `HELP_TEXT`. No request handling,
calendar parsing, or date calculations live here.

### `app/database.js` and `app/expense.js`

`database.js` exports the shared connection with WAL and a busy timeout.
`expense.js` creates the expense table and index, then exposes these operations:

| Function | Responsibility |
| --- | --- |
| `expenseError()` | Build a readable expense-input error. |
| `currencyDigits()` | Validate ISO currencies and obtain their decimal precision. |
| `amountToMinor()` | Convert exact positive decimal strings into safe integer minor units. |
| `decimalAmount()` | Convert stored minor units into an exact decimal string. |
| `formatMoney()` | Format amounts and BigInt totals without float rounding. |
| `validDate()` | Validate real YYYY-MM-DD dates. |
| `localExpenseDate()` | Resolve the local date in the configured expense timezone. |
| `shiftedDate()` | Move a date-only value by whole days without DST assumptions. |
| `parseExpenseRange()` | Resolve days, Monday-based weeks, months, years, and inclusive date ranges. |
| `expenseContext()` | Supply today's date, timezone, and fallback currency to AI. |
| `parseExpenseJson()` | Decode AI output and surface clarification questions. |
| `validatedExpense()` | Validate normalized date, amount, currency, description, and category. |
| `ownerValues()` | Require and normalize both Telegram ownership identifiers. |
| `expenseLine()` | Render one entry with its stable ID and exact amount. |
| `addExpenses()` | Extract/validate a batch and save it transactionally, deduplicating source messages. |
| `listExpenses()` | Return scoped, paginated entries and full-period totals grouped by currency. |
| `findExpense()` | Read one entry belonging to the caller's user and chat. |
| `deleteExpense()` | Delete a selected owned entry only if its version still matches. |
| `changeExpense()` | Extract requested changes, validate them, and apply an optimistic-version update. |
| `sessionKey()` | Identify a workflow by its user/chat pair. |
| `storeSession()` | Bound/expire sessions and issue a new interaction token. |
| `cancelExpenseInput()` | Cancel current input, optionally requiring its exact token. |
| `pendingExpenseInput()` | Return the active input token for a text/media prompt. |
| `pendingExpenseCreation()` | Return only an active add-expenses token so albums cannot target an edit or period prompt. |
| `backButton()` | Build a token-bound cancellation/navigation button. |
| `beginExpenseCreation()` | Open the prompt accepting text, voice, or a photo. |
| `renderExpenseList()` | Render per-currency totals, entry buttons, and pagination. |
| `expensesCommand()` | Open a period prompt or immediately render a supplied range. |
| `handleExpenseInput()` | Process creation/edit/range input while retaining retryable prompts. |
| `handleExpenseCallback()` | Verify owner/token/version, navigate, select, or delete an entry. |

### `app/audio.js`

| Function | Responsibility |
| --- | --- |
| `createAudioMeter()` | Create bounded in-memory sample storage with configurable dB range and clock. |
| Nested `update()` | Validate RMS, peak, and capture activity, then store one sample. |
| Nested `snapshot()` | Return normalized levels and freshness; stale/inactive input returns zero. |
| `recordAudioLevel()` | Record a sample in the running server's meter. |
| `getAudioLevel()` | Return the JSON snapshot consumed by the ESP8266. |
| `isAudioAuthorized()` | Compare the shared bearer token without exposing it. |

### Mac helper and ESP8266 firmware

`AudioMeterApp.startCapture()` configures capture; `AudioAccumulator.stream()`
processes PCM, `takeSample()` computes each reporting window, and
`publishLevel()` posts it. `stopCapture()` and menu actions control capture.
The ESP8266 sketch uses `setup()`/`loop()`, `pollAudioLevel()`, and
`drawAudioBar()`. These run separately from Node.js and the ESP32 calendar sketch.

### `app/calendar.js`

| Function | Responsibility |
| --- | --- |
| `getCalendarData()` | Return the earliest timed/all-day event, or null for an empty calendar. |
| `formatTime()` | Format hours/minutes in the requested timezone, defaulting to the calendar timezone. |
| `addNewEvent()` | Generate parameters, check gaps, insert an available event, or return alternatives. |
| `checkFreeBusyTime()` | Fetch busy periods and calculate free gaps in the requested date range. |
| `calendarDataError()` | Construct the readable invalid-calendar-data error. |
| `parseCalendarJson()` | Decode raw AI JSON, strip optional fences, reject prose, and surface clarification questions. |
| `parseGeneratedEvent()` | Validate generated insert fields and construct primary-calendar parameters. |
| `getCalendarContext()` | Calculate current UTC time and local date for AI requests. |
| `eventDayRange()` | Resolve the complete local days covered by an event. |
| `calculateFreeGaps()` | Clip, sort, and merge busy intervals to find free gaps. |
| `addGap()` | Nested helper adding a free interval with its duration in minutes. |
| `checkGap()` | Check that the proposed event fits entirely inside one free gap. |
| `parseGaps()` | Format free intervals into date/from/to lines in Warsaw time. |
| `eventCreationKey()` | Identify pending event input by chat and user. |
| `beginEventCreation()` | Store an event prompt and return its text and Back button. |
| `consumeEventCreation()` | Consume one pending event description before AI processing. |
| `pendingEventCreation()` | Return the unexpired creation token before downloading media, excluding management prompts. |
| `cancelEventCreation()` | Cancel event input, optionally checking its prompt token. |
| `handleEventCallback()` | Route creation Back or event-management clicks and return response data. |

#### Event management helpers in `app/calendar.js`

| Function | Responsibility |
| --- | --- |
| `storeEventPrompt()` | Replace the user's calendar input state and expire/bound old sessions. |
| `localCalendarDate()` | Get the date in Warsaw time from an instant. |
| `parseCalendarDay()` | Validate YYYY-MM-DD and resolve today/tomorrow in Warsaw. |
| `zonedDayStart()` | Resolve local midnight with its correct DST offset. |
| `calendarDayRange()` | Produce the selected day's exclusive-ended query interval. |
| `fetchCalendarEvents()` | Fetch all API pages of non-cancelled event occurrences. |
| `listEventsForDay()` | Return a day's normalized range and events. |
| `deleteCalendarEvent()` | Delete the chosen Google event ID. |
| `eventInterval()` | Resolve timed/all-day event boundaries into milliseconds. |
| `validateEventPatch()` | Validate proposed fields and retain only the user's selected field. |
| `changeCalendarEvent()` | Fetch current data, request an AI patch, check overlaps, and patch Google. |
| `shortEventTitle()` | Compact event titles for buttons. |
| `eventButtonLabel()` | Format an all-day/timed/overnight button using nested time/day helpers. |
| `managerButton()` | Build a short versioned callback payload. |
| `buildEventDayPrompt()` | Ask for a date and offer Back/cancel. |
| `buildEventList()` | Render a valid page of current selectable event slots. |
| `buildEventFields()` | Return the four-field editing menu. |
| `buildEventChangePrompt()` | Ask for a new field value, optionally showing a retry message. |
| `openEventManager()` | Start a deletion/editing workflow and fetch its initial day if supplied. |
| `deleteEventCommand()` | Return day selection or a clickable deletion list. |
| `changeEventCommand()` | Return day selection or a clickable editing list. |
| `handleCalendarInput()` | Handle a typed day or AI edit instructions and return reply data. |
| `handleEventManagerCallback()` | Handle event selection, deletion, fields, pagination, and Back. |

### `app/note.js`

| Function | Responsibility |
| --- | --- |
| `createNote()` | Parse the AI response, generate a filename, write Markdown, insert metadata. |
| `saveMetadata()` | Transactionally insert/update metadata by filename without duplicate creation. |
| `syncedNoteTitle()` | Derive imported titles from a heading, generated note content, or filename. |
| `scanSyncedNotes()` | Reconcile changed Markdown files and genuinely removed files against SQLite. |
| `syncNotes()` | Serialize/coalesce scans and return index-update counts. |
| `scheduleNoteSync()` | Debounce filesystem changes before indexing. |
| `startNoteSync()` | Scan at startup, start a native watcher, and add a fallback timer. |
| `stopNoteSync()` | Close the watcher and clear timers. |
| `syncNotesCommand()` | Return a local index-refresh summary for Telegram. |
| `normalizeTitle()` | Trim the title and remove a leading Markdown heading marker. |
| `findNote()` | Find a full title or ID; reject ambiguous title matches. |
| `listNotes()` | Return a filtered, sorted page of eight note records. |
| `readNote()` | Return metadata and the original Markdown content. |
| `deleteNote()` | Remove the file and matching metadata; optionally verify the expected filename. |
| `toPlainText()` | Convert Markdown and basic Obsidian wikilinks into readable text. |
| `creationKey()` | Identify a pending creation by chat and user ID. |
| `beginNoteCreation()` | Store a pending prompt and return its text and Back button. |
| `consumeNoteCreation()` | Clear a matching prompt before AI work, rejecting replaced media input tokens. |
| `pendingNoteCreation()` | Return the unexpired note-creation token before downloading media. |
| `cancelNoteCreation()` | Cancel a prompt, optionally checking the Back button's token. |
| `shorten()` | Compact labels without splitting Unicode characters. |
| `textResult()` | Wrap a text message in the command result format. |
| `readResult()` | Read a note, convert it, and build Telegram-sized reply chunks. |
| `prunePickers()` | Expire old selections and limit in-memory session count. |
| `buildPicker()` | Build title and navigation buttons for a page. |
| `openPicker()` | Save a new selection session and return its first page. |
| `readNoteCommand()` | Parse read command input; return content or a selection list. |
| `deleteNoteCommand()` | Parse delete input; perform direct-ID deletion or return a list. |
| `handleNoteCallback()` | Parse a button click, perform its action, return replies/page edits. |

### `app/fs.js`

| Function | Responsibility |
| --- | --- |
| `getNotePath()` | Validate a filename and locate it under the configured notes directory. |
| `getNotesDirectory()` | Return the configured notes directory. |
| `ensureNotesDirectory()` | Create the configured directory for new notes. |
| `listNoteFiles()` | List top-level regular Markdown files, excluding hidden files. |
| `writeNote()` | Create/replace a UTF-8 Markdown file and return its path. |
| `readNote()` | Read UTF-8 text. |
| `deleteNote()` | Delete the file with `unlink()`. |

The note module imports file `readNote()` / `deleteNote()` under the aliases
`readNoteFile` / `deleteNoteFile` to distinguish them from database-aware methods.

### `esp32/calendar_display/calendar_display.ino`

| Function | Responsibility |
| --- | --- |
| `setup()` | Initialize hardware, Wi-Fi, and NTP. |
| `loop()` | Schedule network polls and display redraws. |
| `nowMilliseconds()` | Return local UTC clock time as Unix milliseconds. |
| `clockReady()` | Check that the clock has been initialized. |
| `useServerClock()` | Fall back to the server's HTTP Date header. |
| `wrapTitle()` | Split a UTF-8 title into display-width lines. |
| `formatDuration()` | Format minutes, hours, or days remaining. |
| `fetchNextEvent()` | Fetch and validate calendar JSON and cache it. |
| `drawHeader()` | Draw the inverted badge, countdown, and divider. |
| `drawCalendarIcon()` | Draw the waiting/empty calendar icon. |
| `drawDisplay()` | Render the event state, title pages, times, and progress. |
| `drawRabbitAnimation()` | Draw five seconds of the reference pose followed by five seconds of cabbage-eating from flash bitmaps. |

`RabbitAnimation` in `rabbit_animation.h` supplies `begin()` to initialize the
clock, `update()` to start/finish windows, `isActive()` to select the renderer,
and `elapsed()` to choose the current frame. HTTP polling pauses during the
ten-second sequence and the calendar is restored before polling resumes.
