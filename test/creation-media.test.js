import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";

const exec = promisify(execFile);
const harness = `
  import assert from "node:assert/strict";
  import { mock } from "node:test";
  import Database from ${JSON.stringify(import.meta.resolve("better-sqlite3"))};
  const requests = [], downloads = [], replies = [], inserts = [], logs = [];
  let downloadGate, clarification = false, conflict = false, aiStatus = 200;
  console.error = (...args) => logs.push(args.join(" "));
  mock.module(${JSON.stringify(import.meta.resolve("googleapis/build/src/apis/calendar/index.js"))}, { namedExports: {
    auth: { OAuth2: class { setCredentials() {} } },
    calendar: () => ({
      freebusy: { query: async () => ({ data: { calendars: { primary: { busy: conflict ? [
        { start: "2026-12-10T09:00:00Z", end: "2026-12-10T10:00:00Z" },
      ] : [] } } } }) },
      events: { insert: async (event) => { inserts.push(event); return { data: { id: "event", ...event.requestBody } }; } },
    }),
  } });
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === "api.telegram.org" && url.pathname.includes("/file/bot")) {
      downloads.push(url.pathname);
      if (downloadGate) await downloadGate;
      if (url.pathname.endsWith("broken")) throw new Error("Download failed: " + url.href);
      return new Response("synthetic-media", { status: 200 });
    }
    assert.ok(url.pathname.endsWith("/interactions"));
    const body = await request.json(); requests.push(body);
    if (aiStatus !== 200) return Response.json({ error: { code: aiStatus, message: "synthetic private provider detail", status: "UNAVAILABLE" } }, { status: aiStatus });
    const prompt = typeof body.input === "string" ? body.input : body.input[0].content[0].text;
    let reply;
    if (prompt.startsWith("Format as a Markdown note")) reply = "# Captured note\\n\\nText extracted from screenshot or voice.";
    else if (prompt.startsWith("For given details")) reply = JSON.stringify({ calendarId: "primary", timing: "scheduled", durationMinutes: null,
      requestBody: clarification ? null : { summary: "Dentist", start: { dateTime: "2026-12-10T10:00:00+01:00", timeZone: "Europe/Warsaw" },
        end: { dateTime: "2026-12-10T11:00:00+01:00", timeZone: "Europe/Warsaw" } },
      question: clarification ? "What time does the appointment start?" : "",
    });
    else reply = "Chat reply";
    return new Response(JSON.stringify({ id: "media-test", object: "interaction", status: "completed", model: body.model,
      created: "2026-12-01T12:00:00Z", steps: [{ type: "model_output", content: [{ type: "text", text: reply }] }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  // Keep the real SDK's response/error parsing, but omit retry sleeps in tests.
  const { GoogleGenAI } = await import(${JSON.stringify(import.meta.resolve("@google/genai"))});
  const interactionsGetter = Object.getOwnPropertyDescriptor(GoogleGenAI.prototype, "interactions").get;
  const wrappedClients = new WeakSet();
  mock.getter(GoogleGenAI.prototype, "interactions", function () {
    const interactions = interactionsGetter.call(this);
    if (!wrappedClients.has(interactions)) {
      const create = interactions.create.bind(interactions);
      interactions.create = (request, options) => create(request, { ...options, maxRetries: 0 });
      wrappedClients.add(interactions);
    }
    return interactions;
  });
  const { Bot } = await import(${JSON.stringify(import.meta.resolve("node-telegram-bot-api"))});
  let bot;
  const original = Bot.prototype.command;
  Bot.prototype.command = function (...args) { bot = this; return original.apply(this, args); };
  await import(${JSON.stringify(new URL("../app/bot.js", import.meta.url).href)});
  Bot.prototype.command = original;
  const notes = await import(${JSON.stringify(new URL("../app/note.js", import.meta.url).href)});
  const calendar = await import(${JSON.stringify(new URL("../app/calendar.js", import.meta.url).href)});
  const db = new Database("desknest.db");
  const noteCount = () => db.prepare("SELECT count(*) AS count FROM notes").get().count;
  bot.api.getMe = async () => ({ id: 123456, is_bot: true, first_name: "DeskNest", username: "desknest_test_bot" });
  bot.api.sendChatAction = async () => true;
  bot.api.sendMessage = async (params) => { replies.push(params); return { message_id: replies.length, date: 1, chat: { id: params.chat_id, type: "private" }, text: params.text }; };
  bot.api.answerCallbackQuery = async () => true;
  bot.api.editMessageText = async (params) => { replies.push(params); return true; };
  bot.api.getFile = async ({ file_id }) => ({ file_id, file_path: file_id === "broken" ? "broken" : "attachments/" + file_id, file_size: 20 });
  bot.catch((error) => { throw error; });
  let update = 0;
  const message = async (content, user = 7, chat = 77) => {
    const offset = replies.length;
    await bot.handleUpdate({ update_id: ++update, message: { message_id: update, date: 1,
      chat: { id: chat, type: "private" }, from: { id: user, is_bot: false, first_name: "Tester" },
      ...(typeof content === "string" ? { text: content } : content),
    } });
    return replies.slice(offset);
  };
  const callback = async (data, user = 7) => {
    const offset = replies.length;
    await bot.handleUpdate({ update_id: ++update, callback_query: { id: "cb-" + update, chat_instance: "test", data,
      from: { id: user, is_bot: false, first_name: "Tester" },
      message: { message_id: 100, date: 1, chat: { id: 77, type: "private" } },
    } });
    return replies.slice(offset);
  };
  const voice = { voice: { file_id: "voice.ogg", file_unique_id: "v", duration: 3, mime_type: "audio/ogg", file_size: 20 } };
  const photo = { photo: [{ file_id: "small.jpg", file_unique_id: "s", width: 10, height: 10 },
    { file_id: "large.jpg", file_unique_id: "l", width: 100, height: 100 }], caption: "Use these details" };
  const screenshot = { document: { file_id: "screenshot.png", file_unique_id: "d", file_name: "screenshot.png", mime_type: "image/png", file_size: 20 } };
  const owner = { userId: 7, chatId: 77 };
  const content = () => requests.at(-1).input[0].content;
`;

async function runScenario(scenario) {
  const directory = await mkdtemp(join(tmpdir(), "desknest-creation-media-"));
  try {
    await exec(process.execPath, ["--experimental-test-module-mocks", "--input-type=module", "-e", harness + scenario], {
      cwd: directory,
      env: { ...process.env, TELEGRAM_BOT_TOKEN: "123456:test-token", GEMINI_API_KEY: "test-key", ALLOWED_TELEGRAM_USER_IDS: "7,11",
        NOTES_DIRECTORY: join(directory, "notes"), CALENDAR_TIME_ZONE: "Europe/Warsaw", EXPENSE_TIME_ZONE: "Europe/Warsaw", EXPENSE_CURRENCY: "PLN" },
      timeout: 20000,
    });
  } finally { await rm(directory, { recursive: true, force: true }); }
}

test("note and event creation accept voice, photos, and image documents through real bot handlers", () => runScenario(`
  for (const [command, kind] of [["/create", "note"], ["/add_event", "event"]]) {
    for (const media of [voice, photo, screenshot]) {
      const before = kind === "note" ? noteCount() : inserts.length;
      const prompt = (await message(command))[0];
      assert.match(prompt.text, /screenshot.photo/);
      await message(media);
      assert.equal(kind === "note" ? noteCount() : inserts.length, before + 1);
      assert.equal(content()[1].type, media.voice ? "audio" : "image");
      assert.equal(content()[1].mime_type, media.voice ? "audio/ogg" : media.document ? "image/png" : "image/jpeg");
      assert.equal(Buffer.from(content()[1].data, "base64").toString(), "synthetic-media");
      assert.ok(content()[0].text.includes(media.caption || "(none)"));
      if (media === photo) assert.ok(downloads.at(-1).endsWith("large.jpg"));
    }
  }
  assert.equal(noteCount(), 3); assert.equal(inserts.length, 3);
  assert.equal(db.prepare("SELECT title FROM notes LIMIT 1").get().title, "Captured note");
  assert.equal(inserts[0].requestBody.summary, "Dentist");
  for (const command of ["/create", "/create_note", "/add_event"]) {
    const before = command === "/add_event" ? inserts.length : noteCount();
    await message({ ...screenshot, caption: command + " Add details from this screenshot" });
    assert.equal(command === "/add_event" ? inserts.length : noteCount(), before + 1);
    assert.ok(content()[0].text.includes("Add details from this screenshot"));
    assert.ok(!content()[0].text.includes("[object Object]"));
  }
  const before = requests.length;
  await message("/create", 999); await message(voice, 999);
  assert.equal(requests.length, before);
  assert.ok(replies.every(reply => reply.text.length <= 4000));
`));

test("media download errors and invalid files preserve creation prompts, ownership, and event validation", () => runScenario(`
  for (const command of ["/create", "/add_event"]) {
    await message(command);
    const token = command === "/create" ? notes.pendingNoteCreation(owner) : calendar.pendingEventCreation(owner);
    const previousDownloads = downloads.length;
    const before = requests.length;
    await message(photo, 11); await message(voice, 7, 88);
    assert.equal(downloads.length, previousDownloads); assert.equal(requests.length, before);
    await message({ sticker: { file_id: "sticker", type: "regular", width: 10, height: 10 } });
    assert.equal(command === "/create" ? notes.pendingNoteCreation(owner) : calendar.pendingEventCreation(owner), token);
    await message({ document: { file_id: "pdf", mime_type: "application/pdf", file_name: "not-an-image.pdf" } });
    assert.match(replies.at(-1).text, /JPEG, PNG/);
    await message({ photo: [{ file_id: "huge", width: 10, height: 10, file_size: 11 * 1024 * 1024 }] });
    assert.match(replies.at(-1).text, /smaller than 10 MB/);
    await message({ photo: [{ file_id: "broken", width: 10, height: 10 }] });
    assert.match(replies.at(-1).text, /Could not download/);
    assert.equal(command === "/create" ? notes.pendingNoteCreation(owner) : calendar.pendingEventCreation(owner), token);
    await message(voice);
  }
  const before = inserts.length;
  clarification = true;
  await message("/add_event"); await message(photo);
  assert.match(replies.at(-1).text, /What time/); assert.equal(inserts.length, before);
  clarification = false; conflict = true;
  await message("/add_event"); await message(screenshot);
  assert.match(replies.at(-1).text, /already booked/); assert.equal(inserts.length, before);
  assert.ok(logs.every(log => !log.includes("123456:test-token")));
`));

test("cancelled, expired, or replaced creation prompts cannot accept a delayed attachment", () => runScenario(`
  for (const command of ["/create", "/add_event"]) {
    for (const navigation of ["back", "replace", "expire", "cancel"]) {
      let release;
      downloadGate = new Promise(resolve => { release = resolve; });
      const prompt = (await message(command))[0];
      const previousDownloads = downloads.length, before = requests.length;
      const pending = message(photo);
      while (downloads.length === previousDownloads) await new Promise(resolve => setTimeout(resolve, 5));
      const realNow = Date.now;
      if (navigation === "back") await callback(prompt.reply_markup.inline_keyboard[0][0].callback_data);
      if (navigation === "cancel") await message("/cancel");
      if (navigation === "replace") await message(command);
      if (navigation === "expire") Date.now = () => realNow() + 31 * 60 * 1000;
      release(); await pending; downloadGate = undefined;
      Date.now = realNow;
      assert.equal(requests.length, before);
      if (navigation === "replace") {
        assert.ok(command === "/create" ? notes.pendingNoteCreation(owner) : calendar.pendingEventCreation(owner));
        await message(voice);
        assert.equal(requests.length, before + 1);
      }
    }
  }
`));

test("cancel clears only the sender's pending input without AI or data writes", () => runScenario(`
  const expense = await import(${JSON.stringify(new URL("../app/expense.js", import.meta.url).href)});
  const other = { userId: 11, chatId: 77 };
  for (const command of ["/create", "/add_event", "/add_expenses", "/expenses", "/change_event", "/delete_event"]) {
    await message(command);
    notes.beginNoteCreation(other);
    const otherToken = notes.pendingNoteCreation(other);
    const before = requests.length;
    assert.deepEqual(await message("/cancel", 999), []);
    assert.match((await message("/cancel"))[0].text, /cancelled/i);
    assert.equal(requests.length, before);
    assert.equal(notes.pendingNoteCreation(owner), null);
    assert.equal(calendar.pendingEventCreation(owner), null);
    assert.equal(expense.pendingExpenseInput(owner), null);
    assert.equal(await calendar.handleCalendarInput("today", owner), null);
    assert.equal(notes.pendingNoteCreation(other), otherToken);
    assert.equal((await message("Hello"))[0].text, "Chat reply");
    await message("/cancel", 11);
    assert.equal(notes.pendingNoteCreation(other), null);
  }
  assert.match((await message("/cancel"))[0].text, /cancelled/i);
  assert.equal(noteCount(), 0);
  assert.equal(inserts.length, 0);
  assert.equal(db.prepare("SELECT count(*) AS count FROM expenses").get().count, 0);
`));

test("unknown and foreign-bot commands cannot become AI instructions or consume drafts", () => runScenario(`
  const expense = await import(${JSON.stringify(new URL("../app/expense.js", import.meta.url).href)});
  for (const command of ["/create", "/add_event", "/add_expenses", "/expenses", "/cancel"]) {
    await message(command);
    const tokens = () => [notes.pendingNoteCreation(owner), calendar.pendingEventCreation(owner), expense.pendingExpenseInput(owner)];
    const before = requests.length, pending = tokens();
    for (const typo of ["/canel", "/add_expense Coffee 12 PLN", "/unknown@desknest_test_bot"]) {
      const reply = (await message(typo))[0].text;
      assert.match(reply, /Unknown command/);
      assert.ok(reply.includes("/help"));
      assert.deepEqual(tokens(), pending);
      assert.equal(requests.length, before);
    }
    for (const foreign of ["/create@another_bot", "/cancel@another_bot", "/unknown@another_bot"]) {
      assert.deepEqual(await message(foreign), []);
      assert.deepEqual(tokens(), pending);
      assert.equal(requests.length, before);
    }
  }
  assert.equal(noteCount(), 0);
  assert.equal(inserts.length, 0);
  assert.equal(db.prepare("SELECT count(*) AS count FROM expenses").get().count, 0);
  assert.equal((await message("Hello"))[0].text, "Chat reply");
  assert.match((await message("/create@desknest_test_bot"))[0].text, /What should your note contain/);
  assert.match((await message("Write a note"))[0].text, /Its title is Captured note/);
  assert.equal(noteCount(), 1);
`));

test("temporary AI failures explain retrying without leaking provider details or saving data", () => runScenario(`
  for (const status of [503, 429]) {
    aiStatus = status;
    for (const command of ["Hello", "/create Write a note", "/add_event Dentist tomorrow", "/add_expenses Coffee 12 PLN"]) {
      const reply = (await message(command))[0].text;
      assert.match(reply, /AI.*busy|AI.*rate.limit/i);
      assert.match(reply, /try again|resend|reopen/i);
      assert.ok(!reply.includes("synthetic private provider detail"));
      assert.ok(!reply.includes("test-key"));
    }
  }
  assert.equal(noteCount(), 0);
  assert.equal(inserts.length, 0);
  assert.equal(db.prepare("SELECT count(*) AS count FROM expenses").get().count, 0);
  assert.equal(requests.length, 8);
  assert.ok(logs.every(log => !log.includes("synthetic private provider detail")));
  const gemini = await import(${JSON.stringify(new URL("../app/gemini.js", import.meta.url).href)});
  const context = { timeZone: "Europe/Warsaw", localDate: "2026-12-10", defaultCurrency: "PLN" };
  for (const edit of [
    () => gemini.createCalendarEventPatch({ summary: "Dentist" }, "summary", "Rename", context),
    () => gemini.extractExpenseChanges({ text: "Change amount to 15" }, { amount: "12.00" }, context),
  ]) await assert.rejects(edit(), { code: "AI_TEMPORARILY_UNAVAILABLE" });
  aiStatus = 400;
  await message("/cancel");
  assert.equal((await message("Invalid request"))[0].text, "Please try again in a moment.");
  aiStatus = 200;
  await message("/cancel");
  assert.equal((await message("Recovered"))[0].text, "Chat reply");
`));
