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

test("add_event creates only available events and replies with conflicts or errors", async () => {
  const directory = await mkdtemp(join(tmpdir(), "desknest-calendar-"));
  try {
    await cp(new URL("../app", import.meta.url), join(directory, "app"), { recursive: true });
    await cp(new URL("../package.json", import.meta.url), join(directory, "package.json"));
    await symlink(fileURLToPath(new URL("../node_modules", import.meta.url)), join(directory, "node_modules"), "dir");

    const script = `
      import assert from "node:assert/strict";
      import { mock } from "node:test";
      import { Bot } from "node-telegram-bot-api";

      let proposed = {
        calendarId: "primary",
        requestBody: {
          summary: "Dentist",
          start: { dateTime: "2026-12-01T10:00:00+01:00", timeZone: "Europe/Warsaw" },
          end: { dateTime: "2026-12-01T11:00:00+01:00", timeZone: "Europe/Warsaw" },
        },
      };
      let busy = [];
      let freeBusyError = false;
      let insertError = false;
      const inserts = [];
      const queries = [];
      const aiRequests = [];
      const loggedErrors = [];
      console.error = (...args) => loggedErrors.push(args.join(" "));

      // Replace only the Google transport. The actual calendar logic and Gemini
      // JSON extraction run unchanged, with local HTTP response fixtures.
      mock.module(${JSON.stringify(googleUrl)}, { namedExports: {
        auth: { OAuth2: class { setCredentials() {} } },
        calendar: () => ({
          freebusy: { query: async (params) => {
            queries.push(params);
            if (freeBusyError) throw new Error("Request had insufficient authentication scopes.");
            return { data: { calendars: { primary: { busy } } } };
          } },
          events: { insert: async (params) => {
            if (insertError) throw new Error("Insert unavailable");
            inserts.push(params);
            return { data: { id: "created-event", ...params.requestBody } };
          } },
        }),
      } });

      globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        assert.ok(new URL(request.url).pathname.endsWith("/interactions"));
        const body = await request.json();
        aiRequests.push(body);
        return new Response(JSON.stringify({
          id: "test-event-proposal", object: "interaction", status: "completed",
          model: body.model, created: "2026-11-28T12:00:00Z",
          steps: [{ type: "model_output", content: [{ type: "text",
            text: "\\\`\\\`\\\`json\\n" + JSON.stringify(proposed) + "\\n\\\`\\\`\\\`" }] }],
        }), { status: 200, headers: { "content-type": "application/json" } });
      };

      const originalCommand = Bot.prototype.command;
      let bot;
      Bot.prototype.command = function (...args) {
        bot = this;
        return originalCommand.apply(this, args);
      };
      let module;
      try {
        module = await import(${JSON.stringify(pathToFileURL(join(directory, "app/bot.js")).href)});
      } finally {
        Bot.prototype.command = originalCommand;
      }
      const notes = await import(${JSON.stringify(pathToFileURL(join(directory, "app/note.js")).href)});
      const replies = [];
      let commands;
      bot.api.getMe = async () => ({ id: 123456, is_bot: true, first_name: "DeskNest", username: "desknest_test_bot" });
      bot.api.sendChatAction = async () => true;
      bot.api.sendMessage = async (params) => {
        replies.push(params);
        return { message_id: replies.length, date: 1, chat: { id: params.chat_id, type: "private" }, ...params };
      };
      bot.api.setMyCommands = async (params) => { commands = params.commands; return true; };
      bot.catch((error) => { throw error; });
      let updateId = 0;
      const send = async (text, userId = 7) => {
        const start = replies.length;
        await bot.handleUpdate({ update_id: ++updateId, message: {
          message_id: updateId, date: 1, chat: { id: 77, type: "private" },
          from: { id: userId, is_bot: false, first_name: "Tester" }, text,
        } });
        return replies.slice(start);
      };

      await module.registerBotCommands();
      assert.ok(commands.some((command) => command.command === "add_event"));
      assert.ok((await send("/add_event"))[0].text.startsWith("Usage: /add_event"));
      assert.equal(aiRequests.length, 0);
      assert.deepEqual(await send("/add_event Unauthorized meeting", 999), []);
      assert.equal(aiRequests.length, 0);

      await send("/create");
      assert.equal((await send("/add_event Dentist tomorrow at 10:00 for one hour"))[0].text, "Completed.");
      assert.equal(inserts.length, 1);
      assert.deepEqual(inserts[0], proposed);
      assert.match(aiRequests[0].input, /Dentist tomorrow at 10:00 for one hour/);
      assert.equal(notes.consumeNoteCreation({ chatId: 77, userId: 7 }), false);
      assert.equal(queries[0].requestBody.timeMin, "2026-12-01T00:00:00+01:00");
      assert.equal(queries[0].requestBody.timeMax, "2026-12-01T23:59:59.999+01:00");

      busy = [{ start: "2026-12-01T10:30:00+01:00", end: "2026-12-01T12:00:00+01:00" }];
      const conflict = (await send("/add_event Dentist at 10:00"))[0].text;
      assert.match(conflict, /already booked/);
      assert.ok(conflict.includes("01/12/2026 12:00"));
      assert.equal(inserts.length, 1);

      busy = [{ start: "2026-12-01T00:00:00+01:00", end: "2026-12-02T00:00:00+01:00" }];
      assert.match((await send("/add_event Fully booked day"))[0].text, /No free gaps/);
      assert.equal(inserts.length, 1);

      busy = [];
      proposed.requestBody.start.dateTime = "2026-12-01T23:00:00+01:00";
      proposed.requestBody.end.dateTime = "2026-12-02T01:00:00+01:00";
      assert.equal((await send("/add_event Overnight event"))[0].text, "Completed.");
      assert.equal(queries.at(-1).requestBody.timeMax, "2026-12-02T23:59:59.999+01:00");
      assert.equal(inserts.length, 2);

      proposed.requestBody.end.dateTime = "2026-12-01T22:00:00+01:00";
      const queriesBeforeInvalid = queries.length;
      assert.match((await send("/add_event Invalid event"))[0].text, /Could not add/);
      assert.equal(queries.length, queriesBeforeInvalid);
      assert.equal(inserts.length, 2);

      proposed.requestBody.start.dateTime = "2026-12-01T10:00:00+01:00";
      proposed.requestBody.end.dateTime = "2026-12-01T11:00:00+01:00";
      freeBusyError = true;
      assert.match((await send("/add_event Scope failure"))[0].text, /Could not add/);
      assert.equal(inserts.length, 2);
      freeBusyError = false;
      insertError = true;
      assert.match((await send("/add_event Insert failure"))[0].text, /Could not add/);
      assert.equal(inserts.length, 2);
      assert.equal(process.exitCode, undefined);
      assert.ok(loggedErrors.length > 0);
    `;

    await execFileAsync(process.execPath, ["--experimental-test-module-mocks", "--input-type=module", "-e", script], {
      cwd: directory,
      env: {
        ...process.env,
        TELEGRAM_BOT_TOKEN: "123456:test-token",
        GEMINI_API_KEY: "test-key",
        ALLOWED_TELEGRAM_USER_IDS: "7",
      },
      timeout: 20000,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
