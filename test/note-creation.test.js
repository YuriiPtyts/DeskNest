import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";

const execFileAsync = promisify(execFile);

test("guided creation supports Back, scoped drafts, direct input, and normal chat", async () => {
  const directory = await mkdtemp(join(tmpdir(), "desknest-creation-"));
  try {
    // Run the current application against a separate notes folder and database.
    await cp(new URL("../app", import.meta.url), join(directory, "app"), { recursive: true });
    await cp(new URL("../package.json", import.meta.url), join(directory, "package.json"));
    await symlink(fileURLToPath(new URL("../node_modules", import.meta.url)), join(directory, "node_modules"), "dir");

    const script = `
      import assert from "node:assert/strict";
      import { readFile } from "node:fs/promises";
      import Database from "better-sqlite3";
      import { Bot } from "node-telegram-bot-api";

      const requests = [];
      globalThis.fetch = async (input, init) => {
        const request = new Request(input, init);
        assert.ok(new URL(request.url).pathname.endsWith("/interactions"));
        const body = await request.json();
        requests.push(body);
        const isNote = body.input.startsWith("Format as a Markdown note");
        const text = isNote ? "# Test note " + requests.length + "\\n\\nSaved **Markdown** content." : "Chat reply";
        return new Response(JSON.stringify({
          id: "test-interaction-" + requests.length,
          object: "interaction", status: "completed", model: body.model,
          created: "2026-11-28T12:00:00Z",
          steps: [{ type: "model_output", content: [{ type: "text", text }] }],
        }), { status: 200, headers: { "content-type": "application/json" } });
      };

      const originalCommand = Bot.prototype.command;
      let bot;
      Bot.prototype.command = function (...args) {
        bot = this;
        return originalCommand.apply(this, args);
      };
      try {
        await import(${JSON.stringify(pathToFileURL(join(directory, "app/bot.js")).href)});
      } finally {
        Bot.prototype.command = originalCommand;
      }

      const db = new Database("desknest.db");
      const count = () => db.prepare("SELECT count(*) AS count FROM notes").get().count;
      const replies = [];
      const messages = new Map();
      const acknowledgements = [];
      bot.api.getMe = async () => ({ id: 123456, is_bot: true, first_name: "DeskNest", username: "desknest_test_bot" });
      bot.api.sendChatAction = async () => true;
      bot.api.sendMessage = async (params) => {
        const message = { ...params, message_id: replies.length + 100,
          date: 1, chat: { id: params.chat_id, type: "private" } };
        replies.push(message);
        messages.set(message.message_id, message);
        return message;
      };
      bot.api.editMessageText = async (params) => {
        const message = messages.get(params.message_id);
        Object.assign(message, params);
        return message;
      };
      bot.api.answerCallbackQuery = async (params) => { acknowledgements.push(params); return true; };
      bot.catch((error) => { throw error; });

      let updateId = 0;
      const send = async (text, userId = 7, chatId = 77) => {
        const start = replies.length;
        await bot.handleUpdate({ update_id: ++updateId, message: {
          message_id: updateId, date: 1, chat: { id: chatId, type: "private" },
          from: { id: userId, is_bot: false, first_name: "Tester" }, text,
        } });
        return replies.slice(start);
      };
      const click = async (message, data, userId = 7) => {
        const start = replies.length;
        await bot.handleUpdate({ update_id: ++updateId, callback_query: {
          id: "callback-" + updateId, chat_instance: "test", message, data,
          from: { id: userId, is_bot: false, first_name: "Tester" },
        } });
        return replies.slice(start);
      };
      const begin = async () => {
        const [prompt] = await send("/create");
        assert.match(prompt.text, /What should your note contain/);
        const back = prompt.reply_markup.inline_keyboard[0][0];
        assert.match(back.text, /Back/);
        assert.ok(Buffer.byteLength(back.callback_data) <= 64);
        return { prompt, data: back.callback_data };
      };

      assert.deepEqual(await send("/create", 999), []);
      const first = await begin();
      assert.equal(requests.length, 0);
      assert.equal(count(), 0);
      await click(first.prompt, first.data);
      assert.match(first.prompt.text, /Note creation cancelled/);
      assert.deepEqual(first.prompt.reply_markup.inline_keyboard, []);
      assert.equal((await send("Hello after Back"))[0].text, "Chat reply");
      assert.equal(count(), 0);

      // A Back button from an old prompt cannot cancel a newer prompt.
      await begin();
      await click(first.prompt, first.data);
      const created = await send("Write about OAuth");
      assert.match(created[0].text, /Its title is Test note/);
      assert.match(requests.at(-1).input, /Format as a Markdown note.*Write about OAuth/);
      assert.equal(count(), 1);
      const row = db.prepare("SELECT * FROM notes ORDER BY id DESC LIMIT 1").get();
      assert.equal(await readFile("notes/" + row.filename, "utf8"), "# " + row.title + "\\n\\nSaved **Markdown** content.");

      // Drafts belong to a user/chat, including their Back button.
      const own = await begin();
      assert.match((await click(own.prompt, own.data, 11))[0].text, /no longer active for you/);
      assert.equal((await send("Another user's chat", 11))[0].text, "Chat reply");
      assert.equal((await send("Another chat", 7, 88))[0].text, "Chat reply");
      await send("Save my own note");
      assert.equal(count(), 2);

      const protectedPrompt = await begin();
      await click(protectedPrompt.prompt, protectedPrompt.data, 999);
      assert.equal(acknowledgements.at(-1).text, "Access denied.");
      await send("Save after unauthorized Back");
      assert.equal(count(), 3);

      // The direct command still works and clears an earlier pending prompt.
      await begin();
      assert.match((await send("/create_note Direct instructions"))[0].text, /Its title is Test note/);
      assert.equal(count(), 4);
      assert.equal((await send("Normal chat again"))[0].text, "Chat reply");
      assert.equal(count(), 4);

      for (const command of ["/start", "/read", "/delete"]) {
        await begin();
        await send(command);
        assert.equal((await send("Normal chat after navigation"))[0].text, "Chat reply");
        assert.equal(count(), 4);
      }

      // Non-text updates do not consume the pending instruction prompt.
      await begin();
      assert.deepEqual(await send(undefined), []);
      await send("Save after a non-text message");
      assert.equal(count(), 5);
      const realNow = Date.now;
      await begin();
      try {
        Date.now = () => realNow() + 31 * 60 * 1000;
        assert.equal((await send("After timeout"))[0].text, "Chat reply");
        assert.equal(count(), 5);
      } finally {
        Date.now = realNow;
      }
      db.close();
    `;

    const { stderr } = await execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: directory,
      env: {
        ...process.env,
        TELEGRAM_BOT_TOKEN: "123456:test-token",
        GEMINI_API_KEY: "test-key",
        ALLOWED_TELEGRAM_USER_IDS: "7,11",
        NOTES_DIRECTORY: join(directory, "notes"),
      },
      timeout: 20000,
    });
    assert.equal(stderr, "");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
