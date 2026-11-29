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
    KEY --> GET["calendar.getCalendarData() — awaited once"]
    GET --> GOOGLE["calendar.events.list(): primary; timeMin=now; limit=1"]
    GOOGLE --> TIMES["Nested formatTime() formats start/end"]
    TIMES --> DATA["Return title, startsAt, endsAt, timeLabel, current"]
    GET -->|"request/format error"| ERR["Log error; set exitCode=1; return undefined"]
    DATA --> SNAPSHOT["server.js stores const data"]
    ERR --> SNAPSHOT
    SNAPSHOT --> LISTEN["app.listen(PORT, 192.168.1.13)"]
    LISTEN --> RUN["bot.runBot()"]
    RUN --> MENU["registerBotCommands() → Telegram setMyCommands()"]
    MENU --> POLL["run(bot)"]
    POLL --> TG["Telegram long polling dispatches updates"]
    LISTEN --> HTTP["GET /next handler"]
    HTTP --> SEND["res.send(data): the startup snapshot"]
    LISTEN --> FALLBACK["Unmatched request → 404 handler"]
```

Importing `bot.js` registers the handlers but does not start polling. Importing
`note.js` initializes the database. The calendar fetch occurs before the HTTP
listener and `runBot()`; it is not repeated inside the `/next` route.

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
    ROUTE -->|"/add_event"| EVENT["calendar.addNewEvent(description)"]
    EVENT --> EVENTREPLY["ctx.reply(): Completed, free gaps, or an error"]
    ROUTE -->|"/read or /read_note"| READ["note.readNoteCommand(input, owner)"]
    ROUTE -->|"/delete or /delete_note"| DELETE["note.deleteNoteCommand(input, owner)"]
    ROUTE -->|"notes: button callback"| ACK["ctx.answerCallbackQuery()"]
    ACK --> CALLBACK["note.handleNoteCallback(data, owner)"]
    READ --> RESULT["Return messages and optional edit payload"]
    DELETE --> RESULT
    CALLBACK --> RESULT
    RESULT --> PRINT["bot.printNoteResult(ctx, result)"]
    PRINT --> REPLY["ctx.reply() for each message"]
    PRINT --> EDIT["ctx.editMessageText() for a refreshed picker"]
    READ -.->|"error"| NOTEERR["bot.reportNoteError(ctx, error) → reply"]
    DELETE -.->|"error"| NOTEERR
    CALLBACK -.->|"error"| NOTEERR
    ROUTE -->|"ordinary text"| PENDING{"consumeNoteCreation(owner)?"}
    PENDING -->|"yes"| GENERATE
    PENDING -->|"no"| CHAT["gemini.askAi(message)"]
    CHAT --> CHUNKS["output_text → chunks of up to 4000 → ctx.reply()"]
    UPDATE -.->|"unhandled handler error"| CATCH["bot.catch() logs the error"]
```

The `ctx` object stays in `bot.js`. Note functions receive strings and ownership
data (`chatId`, `userId`) and return reply data. They do not start polling or
send Telegram messages themselves. `/create` and normal chat have their own
error replies; note command failures go through `reportNoteError()`.
The first `bot.use()` middleware checks the sender's numeric user ID before
any command, AI message, or callback handler. An empty allowlist denies everyone.
Guided creation is keyed by `creationKey(owner)` (user + chat). A prompt is
consumed before AI work begins, so only one message is used. `/start`, `/read`,
`/delete`, and `/add_event` cancel a pending creation. A direct `/create <instructions>` also
cancels any older prompt before generating the new note.

## 3. Creating, reading, deleting, and converting notes

```mermaid
flowchart TD
    MAKE["gemini.makeNoteWithAi(message)"] --> API["ai.interactions.create(): request Markdown"]
    API --> CREATE["note.createNote(response)"]
    CREATE --> VALIDATE["Validate response.output_text"]
    VALIDATE --> TITLE["First line → normalizeTitle()"]
    TITLE --> NAME["Generate note-timestamp-UUID.md"]
    NAME --> WRITE["fs.writeNote(filename, Markdown)"]
    WRITE --> INSERT["INSERT notes(title, filename)"]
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
    VALIDATE --> EXT["Add .md if missing; join with project notes folder"]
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
    LOOP -->|"first connection / every 30 s"| FETCH["fetchNextEvent()"]
    FETCH --> HTTP["HTTP GET /next + deserializeJson()"]
    HTTP --> VALIDATE["Validate 64-bit start/end timestamps"]
    VALIDATE --> WRAP["wrapTitle() on title changes"]
    VALIDATE --> CLOCK["useServerClock(HTTP Date)"]
    CLOCK --> READY["clockReady()"]
    READY -->|"clock not ready"| SET["Parse Date; settimeofday()"]
    WRAP --> CACHE["Cache event data locally"]
    CLOCK --> CACHE
    LOOP -->|"every 100 ms"| DRAW["drawDisplay()"]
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
    COMMAND["/add_event description"] --> VALIDATE["Check description; cancel pending note prompt"]
    VALIDATE --> ADD["calendar.addNewEvent(message)"]
    ADD --> GENERATE["gemini.createNewCalendarEvent(message)"]
    GENERATE --> JSON["Strip Markdown fences; JSON.parse() event parameters"]
    JSON --> DATES["Read requestBody.start/end.dateTime; validate times"]
    DATES --> QUERY["checkFreeBusyTime(start day, end day)"]
    QUERY --> API["calendar.freebusy.query()"]
    API --> GAPS["Sort busy intervals; addGap() builds free intervals"]
    GAPS --> FITS{"await checkGap(start, end, free)?"}
    FITS -->|"yes"| INSERT["calendar.events.insert(parameters)"]
    INSERT --> DONE["Return Completed."]
    FITS -->|"no"| FORMAT["parseGaps(free)"]
    FORMAT --> ALTERNATIVES["Return available ranges or no-free-gaps message"]
    DONE --> REPLY["bot.js sends returned text in chunks"]
    ALTERNATIVES --> REPLY
    ADD -.->|"failure"| ERROR["Rethrow; bot command sends a failure reply"]
```

The availability query spans all dates touched by the proposed event. Gap
formatting uses `Europe/Warsaw`. The operation returns a string for the bot to
send. It does not update `server.js`'s startup-only `/next` snapshot.

## Function inventory

### `app/server.js`

Top-level startup, an anonymous `/next` handler, an anonymous 404 handler, and
the `app.listen()` callback. No named functions are declared in this file.

### `app/bot.js`

| Function / handler | Responsibility |
| --- | --- |
| `registerBotCommands()` | Publish command descriptions for Telegram's slash-command menu. |
| `runBot()` | Register the command menu, then start the Telegram runner. |
| `printNoteResult()` | Send returned messages and edit a returned picker. |
| `reportNoteError()` | Convert note-action errors into a chat reply. |
| `createNoteFromInstructions()` | Generate Markdown, save the note, and reply with its title/path. |
| First `bot.use()` middleware | Enforce the Telegram user allowlist before routing any updates. |
| `/start`, `/help`, `/status` handlers | Welcome, command guide, uptime. |
| `/create` handler | Start a guided prompt or generate a note from supplied instructions. |
| `/add_event` handler | Pass an event description to `calendar.addNewEvent()` and send its returned text. |
| `/read`, `/delete` handlers | Call note command functions and print their results. |
| `callback_query` handler | Acknowledge a click; delegate to `handleNoteCallback()`. |
| `message` handler | Consume pending note instructions, or handle general Gemini chat. |
| `bot.catch()` callback | Log unhandled bot errors. |

### `app/gemini.js`

| Function | Responsibility |
| --- | --- |
| `askAi()` | Request a plain-text chat answer. |
| `makeNoteWithAi()` | Request a Markdown note matching the user's instructions. |
| `createNewCalendarEvent()` | Generate event parameters and parse the JSON from Gemini's reply. |

### `app/calendar.js`

| Function | Responsibility |
| --- | --- |
| `getCalendarData()` | Fetch and format the earliest event that has not ended. |
| `formatTime()` | Nested helper formatting a timestamp as local hours/minutes. |
| `addNewEvent()` | Generate parameters, check gaps, insert an available event, or return alternatives. |
| `checkFreeBusyTime()` | Fetch busy periods and calculate free gaps in the requested date range. |
| `addGap()` | Nested helper adding a free interval with its duration in minutes. |
| `checkGap()` | Check that the proposed event fits entirely inside one free gap. |
| `parseGaps()` | Format free intervals into date/from/to lines in Warsaw time. |

### `app/note.js`

| Function | Responsibility |
| --- | --- |
| `createNote()` | Parse the AI response, generate a filename, write Markdown, insert metadata. |
| `normalizeTitle()` | Trim the title and remove a leading Markdown heading marker. |
| `findNote()` | Find a full title or ID; reject ambiguous title matches. |
| `listNotes()` | Return a filtered, sorted page of eight note records. |
| `readNote()` | Return metadata and the original Markdown content. |
| `deleteNote()` | Remove the file and matching metadata; optionally verify the expected filename. |
| `toPlainText()` | Convert Markdown and basic Obsidian wikilinks into readable text. |
| `creationKey()` | Identify a pending creation by chat and user ID. |
| `beginNoteCreation()` | Store a pending prompt and return its text and Back button. |
| `consumeNoteCreation()` | Clear a prompt and report whether the next text should create a note. |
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
| `getNotePath()` | Validate a note filename and locate it under `notes/`. |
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
