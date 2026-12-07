import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";

const execFileAsync = promisify(execFile);
const botUrl = new URL("../app/bot.js", import.meta.url).href;
const libraryUrl = new URL(
  "../node_modules/node-telegram-bot-api/dist/core/index.js",
  import.meta.url,
).href;

// Import the real bot in a separate process so each configuration gets its own
// module state and SQLite database, without using the developer's notes or keys.
async function checkAccess(allowlist, allowedIds) {
  const directory = await mkdtemp(join(tmpdir(), "desknest-access-"));
  const script = `
    import assert from "node:assert/strict";
    let networkCalls = 0;
    globalThis.fetch = async () => {
      networkCalls++;
      throw new Error("Network is disabled during access tests");
    };

    const { Bot } = await import(${JSON.stringify(libraryUrl)});
    const originalCommand = Bot.prototype.command;
    let bot;
    Bot.prototype.command = function (...args) {
      bot = this;
      return originalCommand.apply(this, args);
    };
    try {
      await import(${JSON.stringify(botUrl)});
    } finally {
      Bot.prototype.command = originalCommand;
    }

    const replies = [];
    const answers = [];
    bot.api.getMe = async () => ({
      id: 123456, is_bot: true, first_name: "DeskNest", username: "desknest_test_bot",
    });
    bot.api.sendMessage = async (params) => {
      replies.push(params);
      return { message_id: replies.length, date: 1,
        chat: { id: params.chat_id, type: "private" }, text: params.text };
    };
    bot.api.answerCallbackQuery = async (params) => { answers.push(params); return true; };
    bot.catch((error) => { throw error; });

    let updateId = 0;
    const message = async (text, userId, chatId = 77) => {
      const offset = replies.length;
      await bot.handleUpdate({ update_id: ++updateId, message: {
        message_id: updateId, date: 1, chat: { id: chatId, type: "private" },
        ...(userId === undefined ? {} : { from: { id: userId, is_bot: false, first_name: "Tester" } }),
        text,
      } });
      return replies.slice(offset);
    };
    const callback = async (userId) => {
      const offset = replies.length;
      await bot.handleUpdate({ update_id: ++updateId, callback_query: {
        id: "callback-" + updateId, chat_instance: "test",
        from: { id: userId, is_bot: false, first_name: "Tester" },
        message: { message_id: 100, date: 1, chat: { id: 77, type: "private" } },
        data: "notes:000000000000:select:1",
      } });
      return replies.slice(offset);
    };

    for (const id of ${JSON.stringify(allowedIds)}) {
      assert.match((await message("/status", id))[0].text, /DeskNest is running/);
      assert.match((await message("/help", id))[0].text, /DeskNest commands/);
      assert.match((await callback(id))[0].text, /list expired/);
      assert.equal(answers.at(-1).text, undefined);
    }

    // A matching chat ID must never substitute for the sender's user ID.
    for (const text of ["/start", "/help", "/status", "/create private note", "/read", "/delete id:1", "/sync_notes", "/add_event Private meeting", "/delete_event today", "/change_event today", "/add_expenses Private purchase", "/expenses today", "/delete_expenses today", "/change_expenses today", "Hello AI"]) {
      assert.deepEqual(await message(text, 999, 7), []);
    }
    assert.deepEqual(await message("/status", undefined), []);
    assert.deepEqual(await callback(999), []);
    assert.equal(answers.at(-1).text, "Access denied.");
    assert.equal(networkCalls, 0);
  `;

  try {
    const { stderr } = await execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: directory,
      env: {
        ...process.env,
        TELEGRAM_BOT_TOKEN: "123456:test-token",
        GEMINI_API_KEY: "test-key",
        ALLOWED_TELEGRAM_USER_IDS: allowlist,
        NOTES_DIRECTORY: join(directory, "notes"),
      },
      timeout: 15000,
    });
    assert.equal(stderr, "");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("allowlisted users can use real commands and callbacks; other users cannot", async () => {
  await checkAccess("7, 11, invalid, -77", [7, 11]);
});

test("an empty allowlist denies all updates", async () => {
  await checkAccess("", []);
});

test("invalid entries do not authorize unknown senders", async () => {
  await checkAccess("undefined, NaN, -77, 7x", []);
});
