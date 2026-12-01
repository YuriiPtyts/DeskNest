import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";

const execFileAsync = promisify(execFile);
const googleUrl = import.meta.resolve("googleapis/build/src/apis/calendar/index.js");

test("day-based event menus delete selected occurrences and apply AI-selected field changes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "desknest-event-management-"));
  try {
    await cp(new URL("../app", import.meta.url), join(directory, "app"), { recursive: true });
    await cp(new URL("../package.json", import.meta.url), join(directory, "package.json"));
    await symlink(fileURLToPath(new URL("../node_modules", import.meta.url)), join(directory, "node_modules"), "dir");
    const script = `
      import assert from "node:assert/strict";
      import { mock } from "node:test";
      import { Bot } from "node-telegram-bot-api";

      const events = new Map();
      for (let i = 1; i <= 10; i++) {
        const id = i === 9 ? "event-9-instance" : "event-" + i;
        events.set(id, { id, etag: "etag-" + i,
          summary: i === 1 ? "Target" : i === 2 || i === 3 ? "Meeting" : i === 9 ? "Recurring standup" : "Event " + i,
          ...(i === 9 ? { recurringEventId: "series-id" } : {}),
          description: "Original description", location: "Original location",
          start: { dateTime: "2026-12-01T" + String(i + 8).padStart(2, "0") + ":00:00+01:00", timeZone: "Europe/Warsaw" },
          end: { dateTime: "2026-12-01T" + String(i + 9).padStart(2, "0") + ":00:00+01:00", timeZone: "Europe/Warsaw" },
        });
      }
      events.set("all-day", { id: "all-day", etag: "all-day-etag", summary: "All-day reminder", transparency: "transparent",
        start: { date: "2026-12-01" }, end: { date: "2026-12-02" } });
      events.set("overnight", { id: "overnight", summary: "Overnight",
        start: { dateTime: "2026-11-30T23:00:00+01:00" }, end: { dateTime: "2026-12-01T01:00:00+01:00" } });
      const lists = [], deletes = [], patches = [], aiRequests = [], errors = [];
      let proposal = { summary: "Focus", location: "Do not change this field" };
      let conflicts = [];
      let failDelete = false, failList = false;
      console.error = (...args) => errors.push(args.join(" "));
      const interval = (event) => ({
        start: Date.parse(event.start.dateTime ?? event.start.date + "T00:00:00+01:00"),
        end: Date.parse(event.end.dateTime ?? event.end.date + "T00:00:00+01:00"),
      });
      const missing = () => Object.assign(new Error("Not found"), { code: 404 });
      mock.module(${JSON.stringify(googleUrl)}, { namedExports: {
        auth: { OAuth2: class { setCredentials() {} } },
        calendar: () => ({ events: {
          list: async (params) => {
            lists.push(params);
            if (failList) throw Object.assign(new Error("Forbidden"), { code: 403 });
            const found = [...events.values(), ...conflicts].filter((event) => {
              const span = interval(event);
              return span.end > Date.parse(params.timeMin) && span.start < Date.parse(params.timeMax);
            }).sort((a, b) => interval(a).start - interval(b).start);
            return { data: { items: structuredClone(params.pageToken ? found.slice(6) : found.slice(0, 6)),
              ...(!params.pageToken && found.length > 6 ? { nextPageToken: "second" } : {}) } };
          },
          get: async ({ eventId }) => {
            if (!events.has(eventId)) throw missing();
            return { data: structuredClone(events.get(eventId)) };
          },
          delete: async (params) => {
            deletes.push(params);
            if (failDelete) throw Object.assign(new Error("Forbidden"), { code: 403 });
            if (!events.delete(params.eventId)) throw missing();
            return { data: "" };
          },
          patch: async (params, options) => {
            if (!events.has(params.eventId)) throw missing();
            const current = events.get(params.eventId);
            assert.equal(options?.headers?.["If-Match"], current.etag);
            patches.push(structuredClone(params));
            const updated = { ...current, ...structuredClone(params.requestBody), etag: "updated-" + patches.length };
            for (const key of ["start", "end"]) {
              if (params.requestBody[key]) {
                updated[key] = Object.fromEntries(Object.entries(params.requestBody[key]).filter(([, value]) => value !== null));
              }
            }
            events.set(params.eventId, updated);
            return { data: structuredClone(updated) };
          },
        } }),
      } });
      globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        assert.ok(new URL(request.url).pathname.endsWith("/interactions"));
        const body = await request.json();
        aiRequests.push(body);
        const fence = String.fromCharCode(96).repeat(3);
        const text = body.input.startsWith("Update the selected Google Calendar event field")
          ? fence + "json\\n" + JSON.stringify(proposal) + "\\n" + fence : "Chat reply";
        return new Response(JSON.stringify({ id: "patch-test", object: "interaction", status: "completed",
          model: body.model, created: "2026-11-28T12:00:00Z",
          steps: [{ type: "model_output", content: [{ type: "text", text }] }],
        }), { status: 200, headers: { "content-type": "application/json" } });
      };

      let bot;
      const original = Bot.prototype.command;
      Bot.prototype.command = function (...args) { bot = this; return original.apply(this, args); };
      let module;
      try { module = await import(${JSON.stringify(pathToFileURL(join(directory, "app/bot.js")).href)}); }
      finally { Bot.prototype.command = original; }
      const calendarModule = await import(${JSON.stringify(pathToFileURL(join(directory, "app/calendar.js")).href)});
      const replies = [], answers = [], messages = new Map();
      let registered;
      bot.api.getMe = async () => ({ id: 123456, is_bot: true, first_name: "DeskNest", username: "desknest_test_bot" });
      bot.api.setMyCommands = async (params) => { registered = params.commands; return true; };
      bot.api.sendChatAction = async () => true;
      bot.api.sendMessage = async (params) => {
        assert.ok(params.text.length <= 4096);
        const message = { ...params, message_id: replies.length + 100, date: 1, chat: { id: params.chat_id, type: "private" } };
        replies.push(message); messages.set(message.message_id, message); return message;
      };
      bot.api.editMessageText = async (params) => { const message = messages.get(params.message_id); Object.assign(message, params); return message; };
      bot.api.answerCallbackQuery = async (params) => { answers.push(params); return true; };
      bot.catch((error) => { throw error; });
      let updateId = 0;
      const send = async (text, userId = 7, chatId = 77) => {
        const offset = replies.length;
        await bot.handleUpdate({ update_id: ++updateId, message: { message_id: updateId, date: 1,
          chat: { id: chatId, type: "private" }, from: { id: userId, is_bot: false, first_name: "Tester" }, text } });
        return replies.slice(offset);
      };
      const click = async (message, data, userId = 7) => {
        const offset = replies.length;
        await bot.handleUpdate({ update_id: ++updateId, callback_query: { id: "cb-" + updateId,
          from: { id: userId, is_bot: false, first_name: "Tester" }, chat_instance: "test", message, data } });
        return replies.slice(offset);
      };
      const buttons = (message) => message.reply_markup.inline_keyboard.flat();
      const choose = async (message, text, userId = 7) => {
        const button = buttons(message).find((button) => button.text.includes(text));
        assert.ok(button, "Missing button: " + text);
        return click(message, button.callback_data, userId);
      };
      const selections = (message) => buttons(message).filter((button) => button.callback_data.includes(":select:"));

      // Day queries use local midnight, including short/long DST days.
      const spring = await calendarModule.listEventsForDay("2026-03-29");
      assert.equal((Date.parse(spring.timeMax) - Date.parse(spring.timeMin)) / 3600000, 23);
      const autumn = await calendarModule.listEventsForDay("2026-10-25");
      assert.equal((Date.parse(autumn.timeMax) - Date.parse(autumn.timeMin)) / 3600000, 25);
      const countBeforeInvalid = lists.length;
      await assert.rejects(calendarModule.listEventsForDay("2026-02-30"), { code: "INVALID_DAY" });
      assert.equal(lists.length, countBeforeInvalid);
      const realNow = Date.now;
      try {
        Date.now = () => Date.parse("2026-11-28T23:30:00Z");
        assert.equal((await calendarModule.listEventsForDay("today")).day, "2026-11-29");
        assert.equal((await calendarModule.listEventsForDay("tomorrow")).day, "2026-11-30");
      } finally { Date.now = realNow; }

      await module.registerBotCommands();
      assert.ok(registered.some(({ command }) => command === "delete_event"));
      assert.ok(registered.some(({ command }) => command === "change_event"));
      assert.deepEqual(await send("/delete_event today", 999), []);
      assert.deepEqual(await send("/change_event today", 999), []);
      assert.match((await send("/help"))[0].text, /change_event/);

      const [dayPrompt] = await send("/delete_event");
      assert.match(dayPrompt.text, /Which day's events/);
      const invalidReply = await send("2026-02-30");
      assert.match(invalidReply[0].text, /Use YYYY-MM-DD/);
      const [deleting] = await send("2026-12-01");
      assert.equal(selections(deleting).length, 8);
      assert.match(deleting.text, /12 events/);
      assert.ok(buttons(deleting).every((button) => Buffer.byteLength(button.callback_data) <= 64));
      assert.ok(buttons(deleting).some(({ text }) => text.includes("All day")));
      assert.ok(buttons(deleting).some(({ text }) => text.includes("30/11 23:00–01/12 01:00")));
      assert.ok(lists.some((params) => params.pageToken === "second"));
      assert.ok(lists.every((params) => params.singleEvents && params.calendarId === "primary"));
      const selected = selections(deleting).find(({ text }) => text.includes("10:00–11:00") && text.includes("Meeting"));
      const selectedData = selected.callback_data;
      assert.match((await click(deleting, selectedData, 11))[0].text, /own current event menu/);
      assert.deepEqual(await click(deleting, selectedData, 999), []);
      assert.equal(answers.at(-1).text, "Access denied.");
      assert.equal(deletes.length, 0);
      await click(deleting, selectedData);
      assert.equal(deletes.at(-1).eventId, "event-2");
      assert.ok(events.has("event-3"));
      const deletedCount = deletes.length;
      assert.match((await click(deleting, selectedData))[0].text, /menu changed/);
      assert.equal(deletes.length, deletedCount);

      // A vanished event is removed from the cached menu without affecting others.
      const vanished = selections(deleting).find(({ text }) => text.includes("11:00–12:00") && text.includes("Meeting"));
      events.delete("event-3");
      assert.match((await click(deleting, vanished.callback_data))[0].text, /no longer exists/);
      await choose(deleting, "Next");
      await choose(deleting, "Recurring standup");
      assert.equal(deletes.at(-1).eventId, "event-9-instance");
      assert.notEqual(deletes.at(-1).eventId, "series-id");
      await choose(deleting, "Event 10");
      assert.ok(deleting.text.includes("Page 1/1"));

      // Failed deletes preserve the visible item for a subsequent retry.
      failDelete = true;
      const failTarget = selections(deleting).find(({ text }) => text.includes("Event 8"));
      assert.match((await click(deleting, failTarget.callback_data))[0].text, /denied calendar access/);
      assert.ok(events.has("event-8"));
      failDelete = false;

      const [changing] = await send("/change_event 2026-12-01");
      await choose(changing, "Target");
      assert.deepEqual(buttons(changing).slice(0, 4).map(({ text }) => text), ["Title", "Date and time", "Description", "Location"]);
      await choose(changing, "Back");
      assert.match(changing.text, /Choose an event to change/);
      await choose(changing, "Target");
      const oldTitleButton = buttons(changing).find(({ text }) => text === "Title").callback_data;
      await choose(changing, "Title");
      assert.match(changing.text, /Describe the new title/);
      assert.equal(aiRequests.length, 0);
      const titleReplies = await send("Rename it to Focus");
      assert.match(titleReplies[0].text, /Updated title/);
      assert.deepEqual(patches.at(-1).requestBody, { summary: "Focus" });
      assert.equal(events.get("event-1").location, "Original location");
      assert.ok(aiRequests.at(-1).input.includes("Rename it to Focus"));
      let menu = titleReplies.at(-1);
      const patchCount = patches.length;
      assert.match((await click(changing, oldTitleButton))[0].text, /menu changed/);
      assert.equal(patches.length, patchCount);

      await choose(menu, "Description");
      proposal = { description: "Updated details", summary: "Unwanted title" };
      const descriptionReplies = await send("Set the description to Updated details");
      assert.deepEqual(patches.at(-1).requestBody, { description: "Updated details" });
      assert.equal(events.get("event-1").summary, "Focus");
      menu = descriptionReplies.at(-1);
      await choose(menu, "Location");
      proposal = { location: "" };
      const locationReplies = await send("Remove the location");
      assert.deepEqual(patches.at(-1).requestBody, { location: "" });
      menu = locationReplies.at(-1);

      // Invalid AI values keep the prompt open, and Back returns to field selection.
      await choose(menu, "Title");
      proposal = { summary: 42 };
      const beforeBadPatch = patches.length;
      const badReplies = await send("Invalid generated value");
      assert.match(badReplies[0].text, /Could not apply/);
      assert.equal(patches.length, beforeBadPatch);
      menu = badReplies[0];
      await choose(menu, "Back");
      await choose(menu, "Date and time");
      proposal = { start: { dateTime: "2026-12-01T09:00:00+01:00" }, end: { dateTime: "2026-12-01T10:00:00+01:00" } };
      conflicts = [{ id: "external", start: { dateTime: "2026-12-01T09:30:00+01:00" }, end: { dateTime: "2026-12-01T10:30:00+01:00" } }];
      const conflictReplies = await send("Keep it at nine for one hour");
      assert.match(conflictReplies[0].text, /overlaps another event/);
      assert.equal(patches.length, beforeBadPatch);
      conflicts = [];
      const timeReplies = await send("Use nine to ten");
      assert.match(timeReplies[0].text, /Updated date and time/);
      assert.equal(patches.at(-1).eventId, "event-1");
      assert.equal(patches.at(-1).requestBody.start.date, null);
      menu = timeReplies.at(-1);
      await choose(menu, "Date and time");
      proposal = { start: { dateTime: "2026-12-02T09:00:00+01:00" }, end: { dateTime: "2026-12-02T10:00:00+01:00" } };
      const movedReplies = await send("Move it to the next day");
      assert.match(movedReplies[0].text, /moved outside/);
      assert.ok(!selections(movedReplies.at(-1)).some(({ text }) => text.includes("Focus")));

      // All-day records can be selected and moved using exclusive end dates.
      const [allDayMenu] = await send("/change_event 2026-12-01");
      await choose(allDayMenu, "All-day reminder");
      await choose(allDayMenu, "Date and time");
      proposal = { start: { date: "2026-12-03" }, end: { date: "2026-12-04" } };
      assert.match((await send("Move it to all day December third"))[0].text, /moved outside/);
      assert.equal(patches.at(-1).requestBody.start.dateTime, null);
      assert.equal(events.get("all-day").end.date, "2026-12-04");

      const [backMenu] = await send("/change_event");
      await choose(backMenu, "Back");
      assert.match(backMenu.text, /Calendar action cancelled/);
      assert.equal((await send("Normal chat after Back"))[0].text, "Chat reply");
      failList = true;
      assert.match((await send("/delete_event 2026-12-01"))[0].text, /denied calendar access/);
      failList = false;
      const [expired] = await send("/delete_event 2026-12-01");
      const expiredData = selections(expired)[0].callback_data;
      try {
        Date.now = () => realNow() + 31 * 60 * 1000;
        assert.match((await click(expired, expiredData))[0].text, /menu expired/);
      } finally { Date.now = realNow; }
    `;
    await execFileAsync(process.execPath, ["--experimental-test-module-mocks", "--input-type=module", "-e", script], {
      cwd: directory,
      env: { ...process.env, TELEGRAM_BOT_TOKEN: "123456:test-token", GEMINI_API_KEY: "test-key", ALLOWED_TELEGRAM_USER_IDS: "7,11", NOTES_DIRECTORY: join(directory, "notes") },
      timeout: 20000,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
