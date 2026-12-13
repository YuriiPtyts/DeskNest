import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";

const exec = promisify(execFile);
const harness = `
  import assert from "node:assert/strict";
  import Database from ${JSON.stringify(import.meta.resolve("better-sqlite3"))};
  let aiReply, holdAI, holdDownload, downloadBytes = 0;
  const requests = [], downloads = [], replies = [], logs = [];
  console.error = (...args) => logs.push(args.join(" "));
  Date.now = () => Date.parse("2026-12-01T12:00:00Z");
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === "api.telegram.org" && url.pathname.includes("/file/bot")) {
      downloads.push(url.pathname);
      if (holdDownload) await holdDownload;
      if (url.pathname.endsWith("broken")) throw new Error("Download failed: " + url.href);
      return new Response(downloadBytes ? new Uint8Array(downloadBytes) : "synthetic-attachment", { status: 200 });
    }
    assert.ok(url.pathname.endsWith("/interactions"), url.pathname);
    const body = await request.json(); requests.push(body);
    const reply = aiReply;
    if (holdAI) await holdAI;
    return new Response(JSON.stringify({ id: "expense-test", object: "interaction", status: "completed",
      model: body.model, created: "2026-12-01T12:00:00Z",
      steps: [{ type: "model_output", content: [{ type: "text", text: typeof reply === "string" ? reply : JSON.stringify(reply) }] }],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const { Bot } = await import(${JSON.stringify(new URL("../node_modules/node-telegram-bot-api/dist/core/index.js", import.meta.url).href)});
  const original = Bot.prototype.command;
  let bot;
  Bot.prototype.command = function (...args) { bot = this; return original.apply(this, args); };
  const botModule = await import(${JSON.stringify(new URL("../app/bot.js", import.meta.url).href)});
  Bot.prototype.command = original;
  const expense = await import(${JSON.stringify(new URL("../app/expense.js", import.meta.url).href)});
  const db = new Database("desknest.db");
  bot.api.getMe = async () => ({ id: 123456, is_bot: true, first_name: "DeskNest", username: "desknest_test_bot" });
  bot.api.sendChatAction = async () => true;
  bot.api.sendMessage = async (params) => { replies.push(params); return { message_id: replies.length, date: 1, chat: { id: params.chat_id, type: "private" }, text: params.text }; };
  bot.api.answerCallbackQuery = async () => true;
  bot.api.getFile = async ({ file_id }) => ({ file_id, file_path: file_id === "broken" ? "broken" : "attachments/" + file_id, file_size: 20 });
  bot.catch((error) => { throw error; });
  let update = 0;
  const message = async (content, user = 7, chat = 77, sourceId) => {
    const offset = replies.length;
    await bot.handleUpdate({ update_id: ++update, message: {
      message_id: sourceId ?? update, date: 1, chat: { id: chat, type: "private" },
      from: { id: user, is_bot: false, first_name: "Tester" },
      ...(typeof content === "string" ? { text: content } : content),
    } });
    return replies.slice(offset);
  };
  const callback = async (data, user = 7, chat = 77) => {
    const offset = replies.length;
    await bot.handleUpdate({ update_id: ++update, callback_query: {
      id: "expense-callback-" + update, chat_instance: "test", data,
      from: { id: user, is_bot: false, first_name: "Tester" },
      message: { message_id: 100, date: 1, chat: { id: chat, type: "private" } },
    } });
    return replies.slice(offset);
  };
  const entry = (amount = "12.50", currency = "PLN", date = "2026-12-01", description = "Coffee") =>
    ({ amount, currency, date, description, category: "Food" });
  const extraction = (...expenses) => ({ expenses, question: "" });
  const count = () => db.prepare("SELECT count(*) AS total FROM expenses").get().total;
  const lastContent = () => requests.at(-1).input[0].content;
  const button = (reply, prefix) => reply.reply_markup.inline_keyboard.flat().find(item => item.text.startsWith(prefix)).callback_data;
  const albumPhoto = (group, file, caption = "") => ({ media_group_id: group, caption,
    photo: [{ file_id: "small-" + file, file_unique_id: "small-" + file, width: 10, height: 10 },
      { file_id: file, file_unique_id: file, width: 100, height: 100, file_size: 20 }] });
  const waitUntil = async (condition) => {
    const deadline = performance.now() + 7000;
    while (!condition()) {
      if (performance.now() > deadline) throw new Error("Album processing did not reach the expected state");
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
`;

async function runScenario(scenario) {
  const directory = await mkdtemp(join(tmpdir(), "desknest-expenses-"));
  try {
    await exec(process.execPath, ["--input-type=module", "-e", harness + scenario], {
      cwd: directory,
      env: { ...process.env, TELEGRAM_BOT_TOKEN: "123456:test-token", GEMINI_API_KEY: "test-key",
        ALLOWED_TELEGRAM_USER_IDS: "7,11", NOTES_DIRECTORY: join(directory, "notes"), EXPENSE_CURRENCY: "PLN", EXPENSE_TIME_ZONE: "Europe/Warsaw" },
      timeout: 20000,
    });
  } finally { await rm(directory, { recursive: true, force: true }); }
}

test("real expense commands accept text, voice, and photos; scope records and edit/delete by date", () => runScenario(`
  let menu;
  bot.api.setMyCommands = async ({ commands }) => { menu = commands; return true; };
  await botModule.registerBotCommands();
  for (const command of ["add_expenses", "expenses", "delete_expenses", "change_expenses"]) {
    assert.ok(menu.some(item => item.command === command), "Missing slash command: " + command);
    assert.ok((await message("/help")).some(reply => reply.text.includes("/" + command)));
  }
  aiReply = extraction(entry());
  assert.match((await message("/add_expenses"))[0].text, /voice message/);
  assert.match((await message("Coffee 12.50 PLN today", 7, 77, 1000))[0].text, /Saved 1 expense/);
  assert.equal(count(), 1);
  assert.equal(db.prepare("SELECT amount_minor FROM expenses").get().amount_minor, 1250);
  assert.equal(requests.at(-1).input[0].type, "user_input");
  assert.equal(lastContent()[0].type, "text");
  const calls = requests.length;
  await message("/add_expenses");
  assert.match((await message("Coffee 12.50 PLN today", 7, 77, 1000))[0].text, /Already saved/);
  assert.equal(requests.length, calls);
  assert.equal(count(), 1);

  aiReply = extraction(entry("25.10", "EUR", "2026-12-01", "Lunch"));
  await message("/add_expenses");
  await message({ voice: { file_id: "voice.ogg", file_unique_id: "v", duration: 3, mime_type: "audio/ogg", file_size: 20 } });
  assert.equal(lastContent()[1].type, "audio");
  assert.equal(lastContent()[1].mime_type, "audio/ogg");
  assert.equal(Buffer.from(lastContent()[1].data, "base64").toString(), "synthetic-attachment");

  aiReply = extraction(entry("30.00", "PLN", "2026-12-01", "Groceries"));
  await message("/add_expenses");
  await message({ caption: "Receipt from today", photo: [
    { file_id: "small.jpg", file_unique_id: "s", width: 10, height: 10, file_size: 10 },
    { file_id: "large.jpg", file_unique_id: "l", width: 100, height: 100, file_size: 20 },
  ] });
  assert.ok(downloads.at(-1).endsWith("large.jpg"));
  assert.equal(lastContent()[1].type, "image");
  assert.ok(lastContent()[0].text.includes("Receipt from today"));
  assert.equal(count(), 3);
  const report = (await message("/expenses today"))[0];
  assert.match(report.text, /42.50/); assert.match(report.text, /25.10/);
  assert.match((await message("/expenses today", 11))[0].text, /No expenses/);
  assert.match((await message("/expenses today", 7, 88))[0].text, /No expenses/);

  const choose = (await message("/change_expenses 2026-12-01"))[0];
  const pick = button(choose, "Change #");
  assert.match((await callback(pick, 11))[0].text, /expired/);
  const edit = (await callback(pick))[0];
  assert.match(edit.text, /Send the changes/);
  aiReply = { amount: "19.99", date: "2026-11-30", currency: null, description: null, category: null, question: "" };
  assert.match((await message("Change amount to 19.99 and date to yesterday"))[0].text, /Updated expense/);
  assert.equal(db.prepare("SELECT amount_minor FROM expenses WHERE expense_date = '2026-11-30'").get().amount_minor, 1999);
  assert.match((await message("/expenses yesterday"))[0].text, /19.99/);
  const deletion = (await message("/delete_expenses yesterday"))[0];
  await callback(button(deletion, "Delete #"));
  assert.equal(count(), 2);
  assert.match((await message("/expenses yesterday"))[0].text, /No expenses/);
  assert.equal(await message("/add_expenses", 999).then(rows => rows.length), 0);
  const before = requests.length;
  await message({ voice: { file_id: "unauthorized", duration: 1 } }, 999);
  assert.equal(requests.length, before);
  assert.ok(replies.every(reply => reply.text.length <= 4000));
  aiReply = extraction(entry("2.00", "PLN", "2026-12-01", "Snack"));
  await message({ caption: "/add_expenses Snack 2 PLN", photo: [{ file_id: "caption.jpg", file_unique_id: "c", width: 10, height: 10 }] });
  assert.equal(count(), 3);
`));

test("receipt albums collect sequential Telegram updates into one AI request and one deduplicated batch", () => runScenario(`
  aiReply = extraction(entry("12.50"), entry("4.40", "PLN", "2026-12-01", "Bus ticket"));
  await message("/add_expenses");
  await message(albumPhoto("album-one", "receipt-b.jpg", "Second receipt"), 7, 77, 102);
  await message(albumPhoto("album-one", "receipt-a.jpg", "First receipt"), 7, 77, 101);
  await message(albumPhoto("album-one", "receipt-a.jpg", "First receipt"), 7, 77, 101);
  assert.equal(requests.length, 0);
  await waitUntil(() => count() === 2);
  assert.equal(requests.length, 1);
  assert.equal(lastContent().filter(item => item.type === "image").length, 2);
  assert.ok(lastContent()[0].text.includes("Photo 1: First receipt"));
  assert.ok(lastContent()[0].text.includes("Photo 2: Second receipt"));
  assert.equal(downloads.filter(path => path.endsWith("receipt-a.jpg")).length, 1);
  assert.equal(downloads.filter(path => path.endsWith("receipt-b.jpg")).length, 1);
  assert.equal(db.prepare("SELECT DISTINCT source_message_id FROM expenses").get().source_message_id, "album:album-one");
  assert.match(replies.at(-1).text, /Saved 2 expense/);
  await message(albumPhoto("album-one", "receipt-a.jpg"), 7, 77, 101);
  assert.equal(requests.length, 1); assert.equal(count(), 2);
  // Persisted group identity, not whichever photo arrived first, prevents replay.
  const repeated = await expense.addExpenses({ messageId: 102, mediaGroupId: "album-one", text: "duplicate" }, { userId: 7, chatId: 77 });
  assert.match(repeated.messages[0].text, /Already saved/);
  assert.equal(requests.length, 1); assert.equal(count(), 2);
  await message(albumPhoto("album-one", "late.jpg"), 7, 77, 103);
  assert.match(replies.at(-1).text, /extra photo arrived/);
  assert.equal(count(), 2);
`));

test("album captions can start expense intake on a later photo and groups stay scoped to user and chat", () => runScenario(`
  aiReply = extraction(entry());
  await message(albumPhoto("shared-id", "first.jpg"), 7, 77, 100);
  await message(albumPhoto("shared-id", "second.jpg", "/add_expenses Both were yesterday"), 7, 77, 101);
  await message("/add_expenses", 11, 77);
  await message(albumPhoto("shared-id", "other-user.jpg"), 11, 77, 100);
  await message("/add_expenses", 7, 88);
  await message({ media_group_id: "shared-id", caption: "PNG receipt", document: {
    file_id: "receipt.png", file_unique_id: "png", mime_type: "image/png", file_size: 20,
  } }, 7, 88, 100);
  await waitUntil(() => count() === 3);
  assert.equal(requests.length, 3);
  assert.deepEqual(requests.map(request => request.input[0].content.filter(item => item.type === "image").length).sort(), [1, 1, 2]);
  assert.ok(requests.some(request => request.input[0].content[0].text.includes("Both were yesterday")));
  assert.ok(requests.some(request => request.input[0].content.some(item => item.mime_type === "image/png")));
  for (const owner of [{ userId: 7, chatId: 77 }, { userId: 11, chatId: 77 }, { userId: 7, chatId: 88 }]) {
    assert.equal(expense.listExpenses("today", owner).count, 1);
  }
  const before = downloads.length;
  await message(albumPhoto("denied", "denied.jpg", "/add_expenses"), 999);
  assert.equal(downloads.length, before);
`));

test("album failures do not save partial expenses and cancellation prevents delayed album writes", () => runScenario(`
  aiReply = extraction(entry());
  await message("/add_expenses");
  const originalToken = expense.pendingExpenseCreation({ userId: 7, chatId: 77 });
  await message(albumPhoto("broken-album", "valid.jpg"));
  await message(albumPhoto("broken-album", "broken"));
  await waitUntil(() => replies.some(reply => reply.text.includes("Could not download")));
  assert.equal(count(), 0); assert.equal(requests.length, 0);
  assert.equal(expense.pendingExpenseCreation({ userId: 7, chatId: 77 }), originalToken);

  await message(albumPhoto("cancelled-before-ready", "one.jpg"));
  await message("/cancel");
  await message("/add_expenses");
  const newToken = expense.pendingExpenseCreation({ userId: 7, chatId: 77 });
  await message(albumPhoto("cancelled-before-ready", "two.jpg"));
  await new Promise(resolve => setTimeout(resolve, 1400));
  assert.equal(requests.length, 0); assert.equal(count(), 0);
  assert.equal(expense.pendingExpenseCreation({ userId: 7, chatId: 77 }), newToken);

  let release;
  holdDownload = new Promise(resolve => { release = resolve; });
  const before = downloads.length;
  await message(albumPhoto("cancelled-during-download", "delayed.jpg"));
  await waitUntil(() => downloads.length > before);
  await message("/cancel"); release(); holdDownload = undefined;
  await waitUntil(() => replies.some(reply => reply.text.includes("receipt album was cancelled")));
  assert.equal(count(), 0); assert.equal(requests.length, 0);
  assert.ok(logs.every(log => !log.includes("123456:test-token")));
`));

test("album limits reject oversized groups and an unreadable or invalid receipt rejects the whole batch", () => runScenario(`
  await message("/add_expenses");
  for (let index = 0; index < 11; index++) await message(albumPhoto("too-many", "receipt-" + index + ".jpg"));
  assert.match(replies.at(-1).text, /at most 10 photos/);
  assert.equal(count(), 0); assert.equal(requests.length, 0);

  aiReply = { expenses: [], question: "The second receipt is unreadable. Can you resend it?" };
  await message(albumPhoto("unclear", "one.jpg"));
  await message(albumPhoto("unclear", "two.jpg"));
  await waitUntil(() => replies.some(reply => reply.text.includes("second receipt is unreadable")));
  assert.equal(count(), 0);
  aiReply = extraction(entry("10.00"), entry("1.001"));
  await message(albumPhoto("bad-amount", "one.jpg"));
  await message(albumPhoto("bad-amount", "two.jpg"));
  await waitUntil(() => replies.some(reply => reply.text.includes("too many digits")));
  assert.equal(count(), 0);

  downloadBytes = 7 * 1024 * 1024;
  const before = requests.length;
  await message(albumPhoto("too-large-total", "one.jpg"));
  await message(albumPhoto("too-large-total", "two.jpg"));
  await message(albumPhoto("too-large-total", "three.jpg"));
  await waitUntil(() => replies.some(reply => reply.text.includes("album exceeds 20 MB")));
  assert.equal(count(), 0); assert.equal(requests.length, before);
`));

test("expense ranges, exact amounts, validation, cancellation, and stale edits are safe", () => runScenario(`
  const owner = { userId: 7, chatId: 77 };
  assert.deepEqual(expense.parseExpenseRange("week"), { start: "2026-11-30", end: "2026-12-06" });
  assert.deepEqual(expense.parseExpenseRange("last week"), { start: "2026-11-23", end: "2026-11-29" });
  assert.deepEqual(expense.parseExpenseRange("2024-02"), { start: "2024-02-01", end: "2024-02-29" });
  assert.deepEqual(expense.parseExpenseRange("last month"), { start: "2026-11-01", end: "2026-11-30" });
  assert.deepEqual(expense.parseExpenseRange("2026-12-01..2026-12-10"), { start: "2026-12-01", end: "2026-12-10" });
  assert.equal(expense.parseExpenseRange("today", Date.parse("2026-12-01T23:30:00Z")).start, "2026-12-02");
  assert.throws(() => expense.parseExpenseRange("2026-02-29"));
  assert.throws(() => expense.parseExpenseRange("2026-12-10 2026-12-01"));

  aiReply = extraction(entry("0.10"), entry("0.20"), entry("100", "JPY"), entry("1.234", "KWD"));
  await message("/add_expenses Four purchases");
  const totals = expense.listExpenses("today", owner).totals;
  assert.equal(totals.find(total => total.currency === "PLN").amount_minor, 30n);
  assert.equal(totals.find(total => total.currency === "JPY").amount_minor, 100n);
  assert.equal(totals.find(total => total.currency === "KWD").amount_minor, 1234n);
  const saved = count();
  aiReply = extraction(entry("10.00"), entry("1.001"));
  await message("/add_expenses Invalid fractional cents");
  assert.equal(count(), saved);
  aiReply = { expenses: [], question: "How much did you spend?" };
  assert.match((await message("Unclear purchase"))[0].text, /How much/);
  aiReply = extraction(entry("5"));
  await message("Complete details: five PLN on coffee");
  assert.equal(count(), saved + 1);

  const prompt = (await message("/add_expenses"))[0];
  const oldBack = button(prompt, "‹ Back");
  await message("/add_expenses");
  await callback(oldBack);
  assert.ok(expense.pendingExpenseInput(owner));
  await message("/start");
  assert.equal(expense.pendingExpenseInput(owner), null);

  const row = db.prepare("SELECT * FROM expenses ORDER BY id LIMIT 1").get();
  aiReply = { amount: "2.50", currency: null, date: null, description: null, category: null, question: "" };
  await expense.changeExpense(row.id, { text: "Set amount to 2.50" }, owner, row.version);
  assert.throws(() => expense.deleteExpense(row.id, owner, row.version));
  await assert.rejects(expense.changeExpense(row.id, { text: "Set amount to 99" }, owner, row.version));
  assert.throws(() => expense.deleteExpense(row.id, { userId: 11, chatId: 77 }, row.version + 1));

  let release;
  holdAI = new Promise(resolve => { release = resolve; });
  aiReply = extraction(entry("99.00"));
  await message("/add_expenses");
  const before = count();
  const pending = message("99 PLN on a purchase");
  while (!lastContent()[0].text.includes("99 PLN on a purchase")) await new Promise(resolve => setTimeout(resolve, 5));
  await message("/start");
  release(); await pending; holdAI = undefined;
  assert.equal(count(), before);

  await message("/add_expenses");
  await message({ photo: [{ file_id: "too-large", width: 100, height: 100, file_size: 11 * 1024 * 1024 }] });
  assert.match(replies.at(-1).text, /smaller than 10 MB/);
  await message({ photo: [{ file_id: "broken", width: 10, height: 10 }] });
  assert.match(replies.at(-1).text, /Could not download/);
  assert.ok(logs.every(log => !log.includes("123456:test-token")));
`));

test("expense period menus paginate and cancelled attachment downloads cannot enter a newer workflow", () => runScenario(`
  aiReply = extraction(...Array.from({ length: 10 }, (_, index) => entry("1.00", "PLN", "2026-12-01", "Purchase " + index)));
  await message("/add_expenses Ten small purchases");
  assert.equal(count(), 10);
  const first = (await message("/expenses today"))[0];
  assert.equal((first.text.match(/#[0-9]+/g) || []).length, 8);
  assert.match(first.text, /10.00/);
  const second = (await callback(button(first, "Next")))[0];
  assert.equal((second.text.match(/#[0-9]+/g) || []).length, 2);
  const prompt = (await message("/delete_expenses"))[0];
  const choosing = (await callback(button(prompt, "Today")))[0];
  assert.equal(choosing.reply_markup.inline_keyboard.filter(row => row[0].text.startsWith("Delete #")).length, 8);
  assert.ok(choosing.reply_markup.inline_keyboard.flat().every(item => Buffer.byteLength(item.callback_data) <= 64));

  let release;
  holdDownload = new Promise(resolve => { release = resolve; });
  aiReply = extraction(entry("99.00"));
  await message("/add_expenses");
  const before = requests.length;
  const previousDownloads = downloads.length;
  const pending = message({ photo: [{ file_id: "delayed.jpg", width: 10, height: 10 }] });
  while (downloads.length === previousDownloads) await new Promise(resolve => setTimeout(resolve, 5));
  await message("/add_expenses");
  const currentToken = expense.pendingExpenseInput({ userId: 7, chatId: 77 });
  release(); await pending; holdDownload = undefined;
  assert.equal(count(), 10);
  assert.equal(requests.length, before);
  assert.equal(expense.pendingExpenseInput({ userId: 7, chatId: 77 }), currentToken);

  const list = (await message("/change_expenses today"))[0];
  const edit = (await callback(button(list, "Change #")))[0];
  const selectedId = Number(/#([0-9]+)/.exec(edit.text)[1]);
  const originalAmount = db.prepare("SELECT amount_minor FROM expenses WHERE id = ?").get(selectedId).amount_minor;
  let releaseEdit;
  holdAI = new Promise(resolve => { releaseEdit = resolve; });
  aiReply = { amount: "99.99", currency: null, date: null, description: null, category: null, question: "" };
  const editing = message("Change amount to 99.99");
  while (!lastContent()[0].text.includes("Change amount to 99.99")) await new Promise(resolve => setTimeout(resolve, 5));
  await callback(button(edit, "‹ Back"));
  releaseEdit(); await editing; holdAI = undefined;
  assert.equal(db.prepare("SELECT amount_minor FROM expenses WHERE id = ?").get(selectedId).amount_minor, originalAmount);
`));
