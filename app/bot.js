import "dotenv/config";
import { Bot } from "node-telegram-bot-api";
import { run } from "node-telegram-bot-api/node";
import * as gemini from "./gemini.js";
import * as note from "./note.js";
import * as calendar from "./calendar.js";
import * as expense from "./expense.js";
import { COMMANDS, HELP_TEXT, WELCOME_TEXT } from "./bot-messages.js";

// 1. Setup and access control

const bot = new Bot(process.env.TELEGRAM_BOT_TOKEN);
const startupController = new AbortController();
let stoppingBot = false;
const allowedUsers = new Set(
  (process.env.ALLOWED_TELEGRAM_USER_IDS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => /^[1-9]\d*$/.test(id)),
);

async function authorizeUser(ctx, next) {
  if (allowedUsers.has(String(ctx.from?.id))) return next();
  if (ctx.callbackQuery) await ctx.answerCallbackQuery({ text: "Access denied." });
}

bot.use(authorizeUser);

// 2. Shared reply helpers: modules return data, this file sends it to Telegram.

function ownerOf(ctx) {
  return { chatId: ctx.chatId, userId: ctx.from?.id };
}

function cancelPendingInput(ctx) {
  const owner = ownerOf(ctx);
  note.cancelNoteCreation(owner);
  calendar.cancelEventCreation(owner);
  expense.cancelExpenseInput(owner);
  cancelExpenseAlbums(owner);
}

async function replyText(ctx, text, options = {}) {
  for (let offset = 0; offset < text.length;) {
    let end = Math.min(offset + 4000, text.length);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xD800 && last <= 0xDBFF) end--;
    await ctx.reply({ text: text.slice(offset, end), ...(end === text.length ? options : {}) });
    offset = end;
  }
}

async function printResult(ctx, result) {
  if (typeof result === "string") return replyText(ctx, result);
  for (const { text, ...options } of result.messages) await replyText(ctx, text, options);
  if (result.edit) {
    try {
      await ctx.editMessageText(result.edit);
    } catch (error) {
      if (!/message is not modified/i.test(error.message)) throw error;
    }
  }
}

async function reportError(ctx, error, fallback) {
  console.error("Bot action failed:", error.message);
  let text = fallback;
  if (["MESSAGE_INPUT_ERROR", "EXPENSE_INPUT_ERROR", "AI_TEMPORARILY_UNAVAILABLE"].includes(error.code)) {
    text = error.message;
  } else if (error.code === "EVENT_DETAILS_REQUIRED") {
    text = `${error.message}\n\nTap /add_event and send the complete event details.`;
  } else if (error.code === "INVALID_CALENDAR_JSON") {
    text = `${fallback}\n${error.message}`;
  } else if (error.code === "AMBIGUOUS_TITLE") {
    text = error.message;
  } else if (error.code === "ENOENT") {
    text = "The note is listed in the database, but its file is missing.";
  } else if (Number(error.code ?? error.status) === 403 && /calendar/i.test(fallback)) {
    text = "Google denied calendar access. Check your OAuth permissions and refresh token.";
  }
  await replyText(ctx, text);
}

async function executeCommand(ctx, action, fallback) {
  try {
    await printResult(ctx, await action());
  } catch (error) {
    await reportError(ctx, error, fallback);
  }
}

async function createNoteFromInstructions(ctx, instructions) {
  await ctx.api.sendChatAction({ chat_id: ctx.chatId, action: "typing" });
  const response = await gemini.makeNoteWithAi(instructions);
  const { title, pathOfNote } = await note.createNote(response);
  return `The location of note is ${pathOfNote}.\nIts title is ${title}`;
}

async function addEventFromDescription(ctx, description) {
  await ctx.api.sendChatAction({ chat_id: ctx.chatId, action: "typing" });
  return calendar.addNewEvent(description);
}

function hasMessageAttachment(message) {
  return Boolean(message?.voice || message?.photo?.length || message?.document);
}

async function readMessageInput(ctx, text) {
  const message = ctx.message;
  const input = { text: text ?? message.text ?? message.caption ?? "", messageId: message.message_id, sourceType: "text" };
  const failure = (text) => Object.assign(new Error(text), { code: "MESSAGE_INPUT_ERROR" });
  const imageTypes = new Set(["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif"]);
  if (message.document && !imageTypes.has(message.document.mime_type)) {
    throw failure("Send a screenshot/photo as JPEG, PNG, WebP, or HEIC, or send a voice message or text.");
  }
  const file = message.voice || message.photo?.at(-1) || message.document;
  if (!file) {
    if (!input.text.trim()) throw failure("Send details as text, a screenshot/photo, or a voice message.");
    return input;
  }
  const limit = 10 * 1024 * 1024;
  if (file.file_size > limit) throw failure("Send a photo or voice message smaller than 10 MB.");
  input.sourceType = message.voice ? "voice" : "photo";
  try {
    const details = await ctx.api.getFile({ file_id: file.file_id });
    if (details.file_size > limit) throw failure("Send a photo or voice message smaller than 10 MB.");
    if (!details.file_path) throw failure("Telegram could not provide that attachment. Please resend it.");
    const path = details.file_path.split("/").map(encodeURIComponent).join("/");
    const response = await fetch(`https://api.telegram.org/file/bot${process.env.TELEGRAM_BOT_TOKEN}/${path}`, { signal: AbortSignal.timeout(20000) });
    if (!response.ok || !response.body) throw failure("Could not download that attachment. Please resend it.");
    if (Number(response.headers.get("content-length")) > limit) {
      await response.body.cancel();
      throw failure("Send a photo or voice message smaller than 10 MB.");
    }
    const reader = response.body.getReader(), chunks = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) { await reader.cancel(); throw failure("Send a photo or voice message smaller than 10 MB."); }
        chunks.push(Buffer.from(value));
      }
    } finally { reader.releaseLock(); }
    if (!size) throw failure("That attachment is empty. Please resend it.");
    input.attachment = { type: message.voice ? "audio" : "image", mimeType: message.voice ? (message.voice.mime_type || "audio/ogg") : (message.document?.mime_type || "image/jpeg"),
      data: Buffer.concat(chunks).toString("base64"), sizeBytes: size };
    return input;
  } catch (error) {
    if (error.code === "MESSAGE_INPUT_ERROR") throw error;
    // Download errors must never expose the Telegram token embedded in the URL.
    throw failure("Could not download that attachment. Please resend it.");
  }
}

async function addExpensesFromMessage(ctx, text) {
  const token = expense.pendingExpenseInput(ownerOf(ctx));
  await ctx.api.sendChatAction({ chat_id: ctx.chatId, action: "typing" });
  return expense.handleExpenseInput(await readMessageInput(ctx, text), ownerOf(ctx), token);
}

// Telegram delivers each album photo as a separate update with one media_group_id.
const expenseAlbums = new Map();
const finishedExpenseAlbums = new Map();
const ALBUM_SETTLE_MS = 1200;
const ALBUM_MAX_WAIT_MS = 5000;
const ALBUM_TOTAL_BYTES = 20 * 1024 * 1024;

function closeExpenseAlbum(key, album, silent = false) {
  clearTimeout(album.timer);
  expenseAlbums.delete(key);
  finishedExpenseAlbums.set(key, { messageIds: new Set(album.items.keys()), silent, warned: false, expiresAt: Date.now() + 5 * 60 * 1000 });
  if (finishedExpenseAlbums.size > 1000) finishedExpenseAlbums.delete(finishedExpenseAlbums.keys().next().value);
}

function cancelExpenseAlbums(owner) {
  for (const [key, album] of expenseAlbums) {
    if (album.owner.chatId === owner.chatId && album.owner.userId === owner.userId) closeExpenseAlbum(key, album, true);
  }
}

async function processExpenseAlbum(album) {
  if (!album.token) return { messages: [] };
  const isCurrent = () => !stoppingBot && expense.pendingExpenseCreation(album.owner) === album.token;
  if (!isCurrent()) return { messages: [{ text: "That receipt album was cancelled or replaced. No expenses were saved." }] };
  const items = [...album.items.values()].sort((a, b) => a.ctx.message.message_id - b.ctx.message.message_id);
  const input = { text: "", messageId: items[0].ctx.message.message_id, mediaGroupId: album.groupId, sourceType: "photo", attachments: [] };
  const captions = [];
  let bytes = 0;
  await items[0].ctx.api.sendChatAction({ chat_id: album.owner.chatId, action: "typing" });
  for (const [index, item] of items.entries()) {
    if (!isCurrent()) return { messages: [{ text: "That receipt album was cancelled or replaced. No expenses were saved." }] };
    const photo = await readMessageInput(item.ctx, item.text);
    if (photo.attachment?.type !== "image") throw Object.assign(new Error("Send only receipt photos or image files in an expense album."), { code: "MESSAGE_INPUT_ERROR" });
    bytes += photo.attachment.sizeBytes;
    if (bytes > ALBUM_TOTAL_BYTES) throw Object.assign(new Error("The album exceeds 20 MB. Send a smaller album. No expenses were saved."), { code: "MESSAGE_INPUT_ERROR" });
    input.attachments.push(photo.attachment);
    if (photo.text.trim()) captions.push(`Photo ${index + 1}: ${photo.text.trim()}`);
  }
  input.text = captions.join("\n");
  if (!isCurrent()) return { messages: [{ text: "That receipt album was cancelled or replaced. No expenses were saved." }] };
  return expense.handleExpenseInput(input, album.owner, album.token);
}

async function queueExpenseAlbum(ctx) {
  const message = ctx.message;
  if (!message?.media_group_id || (!message.photo?.length && !message.document)) return false;
  const owner = ownerOf(ctx);
  const key = JSON.stringify([owner.chatId, owner.userId, message.media_group_id]);
  for (const [id, finished] of finishedExpenseAlbums) if (finished.expiresAt <= Date.now()) finishedExpenseAlbums.delete(id);
  const finished = finishedExpenseAlbums.get(key);
  if (finished) {
    if (!finished.silent && !finished.messageIds.has(message.message_id) && !finished.warned) {
      finished.warned = true;
      await ctx.reply({ text: "An extra photo arrived after this album started processing. Use /add_expenses again and send that photo separately once processing finishes." });
    }
    return true;
  }
  const caption = /^\/add_expenses(?:\s+([\s\S]*))?$/.exec(message.caption || "");
  let album = expenseAlbums.get(key);
  if (!album && !caption && !expense.pendingExpenseCreation(owner) &&
      (expense.pendingExpenseInput(owner) || note.pendingNoteCreation(owner) || calendar.pendingEventCreation(owner) || /^\//.test(message.caption || ""))) return false;
  if (!album) {
    if (expenseAlbums.size >= 100) throw Object.assign(new Error("Too many receipt albums are pending. Please try again shortly."), { code: "MESSAGE_INPUT_ERROR" });
    album = { owner, groupId: message.media_group_id, token: expense.pendingExpenseCreation(owner), items: new Map(), startedAt: performance.now() };
    expenseAlbums.set(key, album);
  }
  if (album.items.has(message.message_id)) return true;
  if (caption && !album.token) {
    note.cancelNoteCreation(owner);
    calendar.cancelEventCreation(owner);
    expense.cancelExpenseInput(owner);
    expense.beginExpenseCreation(owner);
    album.token = expense.pendingExpenseCreation(owner);
  }
  if (album.items.size >= 10) {
    closeExpenseAlbum(key, album, true);
    throw Object.assign(new Error("Send at most 10 photos in one receipt album. No expenses were saved."), { code: "MESSAGE_INPUT_ERROR" });
  }
  album.items.set(message.message_id, { ctx, text: caption ? caption[1] || "" : message.caption || "" });
  clearTimeout(album.timer);
  const remaining = Math.max(0, ALBUM_MAX_WAIT_MS - (performance.now() - album.startedAt));
  album.timer = setTimeout(() => {
    closeExpenseAlbum(key, album);
    if (!album.token || stoppingBot) return;
    const first = album.items.values().next().value.ctx;
    void executeCommand(first, () => processExpenseAlbum(album), "Could not process that receipt album. No expenses were saved; use /add_expenses and resend the complete album.");
  }, Math.min(ALBUM_SETTLE_MS, remaining));
  album.timer.unref();
  return true;
}

async function createFromMessage(ctx, kind, text) {
  const owner = ownerOf(ctx);
  const token = kind === "note" ? note.pendingNoteCreation(owner) : calendar.pendingEventCreation(owner);
  if (!token) return { messages: [{ text: "That creation prompt is no longer active. Reopen /create or /add_event." }] };
  const input = await readMessageInput(ctx, text);
  const consumed = kind === "note" ? note.consumeNoteCreation(owner, token) : calendar.consumeEventCreation(owner, token);
  if (!consumed) return { messages: [{ text: "That input was cancelled or replaced. No note or event was created." }] };
  const content = input.attachment ? input : input.text;
  return kind === "note" ? createNoteFromInstructions(ctx, content) : addEventFromDescription(ctx, content);
}

// 3. Basic commands

bot.command("start", async (ctx) => {
  cancelPendingInput(ctx);
  await ctx.reply({ text: WELCOME_TEXT });
});

bot.command("help", (ctx) => replyText(ctx, HELP_TEXT));

bot.command("cancel", async (ctx) => {
  cancelPendingInput(ctx);
  await ctx.reply({ text: "Pending input cancelled. Send /help to choose another command.\nNote or event actions already processing may still finish." });
});

bot.command("status", (ctx) => ctx.reply({
  text: `DeskNest is running.\nUptime: ${Math.floor(process.uptime() / 60)} minutes.`,
}));

// 4. Note commands

bot.command(["create", "create_note"], (ctx) => executeCommand(ctx, async () => {
  const owner = ownerOf(ctx);
  const instructions = ctx.match.trim();
  cancelPendingInput(ctx);
  const prompt = note.beginNoteCreation(owner);
  if (!instructions && !hasMessageAttachment(ctx.message)) return prompt;
  return createFromMessage(ctx, "note", instructions);
}, "Could not create the note. Tap /create to try again."));

bot.command(["read", "read_note"], (ctx) => executeCommand(ctx, () => {
  cancelPendingInput(ctx);
  return note.readNoteCommand(ctx.match, ownerOf(ctx));
}, "Could not read that note. Please try again."));

bot.command(["delete", "delete_note"], (ctx) => executeCommand(ctx, () => {
  cancelPendingInput(ctx);
  return note.deleteNoteCommand(ctx.match, ownerOf(ctx));
}, "Could not delete that note. Please try again."));

bot.command("sync_notes", (ctx) => executeCommand(ctx, () => {
  cancelPendingInput(ctx);
  return note.syncNotesCommand();
},
  "Could not refresh the notes index. Check the notes folder and try again."));

// 5. Calendar commands

bot.command("add_event", (ctx) => executeCommand(ctx, async () => {
  const owner = ownerOf(ctx);
  const description = ctx.match.trim();
  cancelPendingInput(ctx);
  const prompt = calendar.beginEventCreation(owner);
  if (!description && !hasMessageAttachment(ctx.message)) return prompt;
  return createFromMessage(ctx, "event", description);
}, "Could not add the calendar event. Tap /add_event to try again."));

bot.command("delete_event", (ctx) => executeCommand(ctx, () => {
  cancelPendingInput(ctx);
  return calendar.deleteEventCommand(ctx.match, ownerOf(ctx));
}, "Could not complete that calendar action. Try /delete_event again."));

bot.command("change_event", (ctx) => executeCommand(ctx, () => {
  cancelPendingInput(ctx);
  return calendar.changeEventCommand(ctx.match, ownerOf(ctx));
}, "Could not complete that calendar action. Try /change_event again."));

// 6. Expense commands

bot.command("add_expenses", (ctx) => executeCommand(ctx, async () => {
  cancelPendingInput(ctx);
  const prompt = expense.beginExpenseCreation(ownerOf(ctx));
  return ctx.match.trim() || hasMessageAttachment(ctx.message)
    ? addExpensesFromMessage(ctx, ctx.match.trim()) : prompt;
}, "Could not save expenses. Send the complete details again or reopen /add_expenses."));

for (const [commands, action] of [
  [["expenses", "check_expenses"], "view"],
  [["delete_expenses", "delete_expense"], "delete"],
  [["change_expenses", "change_expense"], "change"],
]) {
  bot.command(commands, (ctx) => executeCommand(ctx, () => {
    cancelPendingInput(ctx);
    return expense.expensesCommand(action, ctx.match, ownerOf(ctx));
  }, "Could not open expenses. Please try that command again."));
}

// 7. Inline button routing

bot.on("callback_query", async (ctx, next) => {
  const data = ctx.callbackQuery.data;
  const isNote = data?.startsWith("notes:");
  const isCalendar = data?.startsWith("calendar:");
  const isExpense = data?.startsWith("expenses:");
  if (!isNote && !isCalendar && !isExpense) return next();

  await ctx.answerCallbackQuery();
  await executeCommand(ctx, () => isNote
    ? note.handleNoteCallback(data, ownerOf(ctx))
    : isCalendar ? calendar.handleEventCallback(data, ownerOf(ctx)) : expense.handleExpenseCallback(data, ownerOf(ctx)),
  isCalendar ? "Could not complete that calendar action. Reopen the command and try again."
    : isExpense ? "Could not complete that expense action. Reopen the command and try again."
    : "Could not complete that action. Reopen the command and try again.");
});

// 8. Input routing: expense media/text → calendar edits → note/event creation → chat.

bot.on("message", async (ctx) => {
  const text = ctx.message?.text;
  const owner = ownerOf(ctx);
  let fallback = "Please try again in a moment.";

  try {
    // Registered commands have already run. Never send a typo to AI or save it.
    const unhandledCommand = /^\/[a-z0-9_]+(?:@([a-z0-9_]+))?(?:\s|$)/i.exec(text || "");
    if (unhandledCommand) {
      const target = unhandledCommand[1];
      if (target && target.toLowerCase() !== ctx.me?.username?.toLowerCase()) return;
      return await replyText(ctx, "Unknown command. Send /help to see commands, or /cancel to cancel pending input.");
    }
    if (await queueExpenseAlbum(ctx)) return;
    const captionCommand = /^\/(create|create_note|add_event|add_expenses)(?:\s+([\s\S]*))?$/.exec(ctx.message?.caption || "");
    if (captionCommand && hasMessageAttachment(ctx.message)) {
      cancelPendingInput(ctx);
      const [, command, instructions = ""] = captionCommand;
      if (command === "add_expenses") {
        expense.beginExpenseCreation(owner);
        return await printResult(ctx, await addExpensesFromMessage(ctx, instructions));
      }
      const isNote = command === "create" || command === "create_note";
      fallback = isNote ? "Could not create the note. Tap /create to try again." : "Could not add the calendar event. Tap /add_event to try again.";
      if (isNote) note.beginNoteCreation(owner);
      else calendar.beginEventCreation(owner);
      return await printResult(ctx, await createFromMessage(ctx, isNote ? "note" : "event", instructions));
    }
    if (expense.pendingExpenseInput(owner)) {
      fallback = "Could not process that expense. Send the complete details again or reopen /add_expenses.";
      const result = await addExpensesFromMessage(ctx);
      if (result) return await printResult(ctx, result);
    }
    const calendarResult = text ? await calendar.handleCalendarInput(text, owner) : null;
    if (calendarResult) return await printResult(ctx, calendarResult);

    if ((text || hasMessageAttachment(ctx.message)) && note.pendingNoteCreation(owner)) {
      fallback = "Could not create the note. Tap /create to try again.";
      return await printResult(ctx, await createFromMessage(ctx, "note"));
    }
    if ((text || hasMessageAttachment(ctx.message)) && calendar.pendingEventCreation(owner)) {
      fallback = "Could not add the calendar event. Tap /add_event to try again.";
      return await printResult(ctx, await createFromMessage(ctx, "event"));
    }

    if (!text) return;
    await ctx.api.sendChatAction({ chat_id: ctx.chatId, action: "typing" });
    const response = await gemini.askAi(text);
    await replyText(ctx, response.output_text || "I couldn't generate a reply.");
  } catch (error) {
    await reportError(ctx, error, fallback);
  }
});

bot.catch((error) => console.error("Bot error:", error));

// 9. Startup

export async function registerBotCommands() {
  return bot.api.setMyCommands({ commands: COMMANDS }, startupController.signal);
}

export function stopBot() {
  stoppingBot = true;
  for (const [key, album] of expenseAlbums) closeExpenseAlbum(key, album, true);
  startupController.abort();
  note.stopNoteSync();
  bot.stop();
}

export async function runBot() {
  await note.startNoteSync();
  if (stoppingBot) {
    note.stopNoteSync();
    return;
  }
  await registerBotCommands();
  if (stoppingBot) return;
  await run(bot);
}
