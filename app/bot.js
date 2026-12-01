import "dotenv/config";
import { Bot } from "node-telegram-bot-api";
import { run } from "node-telegram-bot-api/node";
import * as gemini from "./gemini.js";
import * as note from "./note.js";
import * as calendar from "./calendar.js";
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
}

async function replyText(ctx, text) {
  for (let offset = 0; offset < text.length;) {
    let end = Math.min(offset + 4000, text.length);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && last >= 0xD800 && last <= 0xDBFF) end--;
    await ctx.reply({ text: text.slice(offset, end) });
    offset = end;
  }
}

async function printResult(ctx, result) {
  if (typeof result === "string") return replyText(ctx, result);
  for (const message of result.messages) await ctx.reply(message);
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
  if (error.code === "EVENT_DETAILS_REQUIRED") {
    text = `${error.message}\n\nTap /add_event and send the complete event details.`;
  } else if (error.code === "INVALID_CALENDAR_JSON") {
    text = `${fallback}\n${error.message}`;
  } else if (error.code === "AMBIGUOUS_TITLE") {
    text = error.message;
  } else if (error.code === "ENOENT") {
    text = "The note is listed in the database, but its file is missing.";
  } else if (Number(error.code ?? error.status) === 403) {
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

// 3. Basic commands

bot.command("start", async (ctx) => {
  cancelPendingInput(ctx);
  await ctx.reply({ text: WELCOME_TEXT });
});

bot.command("help", (ctx) => ctx.reply({ text: HELP_TEXT }));

bot.command("status", (ctx) => ctx.reply({
  text: `DeskNest is running.\nUptime: ${Math.floor(process.uptime() / 60)} minutes.`,
}));

// 4. Note commands

bot.command(["create", "create_note"], (ctx) => executeCommand(ctx, async () => {
  const owner = ownerOf(ctx);
  const instructions = ctx.match.trim();
  calendar.cancelEventCreation(owner);
  if (!instructions) return note.beginNoteCreation(owner);
  note.cancelNoteCreation(owner);
  return createNoteFromInstructions(ctx, instructions);
}, "Could not create the note. Tap /create to try again."));

bot.command(["read", "read_note"], (ctx) => executeCommand(ctx, () => {
  cancelPendingInput(ctx);
  return note.readNoteCommand(ctx.match, ownerOf(ctx));
}, "Could not read that note. Please try again."));

bot.command(["delete", "delete_note"], (ctx) => executeCommand(ctx, () => {
  cancelPendingInput(ctx);
  return note.deleteNoteCommand(ctx.match, ownerOf(ctx));
}, "Could not delete that note. Please try again."));

bot.command("sync_notes", (ctx) => executeCommand(ctx, () => note.syncNotesCommand(),
  "Could not refresh the notes index. Check the notes folder and try again."));

// 5. Calendar commands

bot.command("add_event", (ctx) => executeCommand(ctx, async () => {
  const owner = ownerOf(ctx);
  const description = ctx.match.trim();
  note.cancelNoteCreation(owner);
  if (!description) return calendar.beginEventCreation(owner);
  calendar.cancelEventCreation(owner);
  return addEventFromDescription(ctx, description);
}, "Could not add the calendar event. Tap /add_event to try again."));

bot.command("delete_event", (ctx) => executeCommand(ctx, () => {
  cancelPendingInput(ctx);
  return calendar.deleteEventCommand(ctx.match, ownerOf(ctx));
}, "Could not complete that calendar action. Try /delete_event again."));

bot.command("change_event", (ctx) => executeCommand(ctx, () => {
  cancelPendingInput(ctx);
  return calendar.changeEventCommand(ctx.match, ownerOf(ctx));
}, "Could not complete that calendar action. Try /change_event again."));

// 6. Inline button routing

bot.on("callback_query", async (ctx, next) => {
  const data = ctx.callbackQuery.data;
  const isNote = data?.startsWith("notes:");
  const isCalendar = data?.startsWith("calendar:");
  if (!isNote && !isCalendar) return next();

  await ctx.answerCallbackQuery();
  await executeCommand(ctx, () => isNote
    ? note.handleNoteCallback(data, ownerOf(ctx))
    : calendar.handleEventCallback(data, ownerOf(ctx)),
  "Could not complete that action. Reopen the command and try again.");
});

// 7. Text routing: calendar edits/day prompts → note creation → event creation → chat.

bot.on("message", async (ctx) => {
  const text = ctx.message?.text;
  if (!text) return;
  const owner = ownerOf(ctx);
  let fallback = "Please try again in a moment.";

  try {
    const calendarResult = await calendar.handleCalendarInput(text, owner);
    if (calendarResult) return await printResult(ctx, calendarResult);

    if (note.consumeNoteCreation(owner)) {
      fallback = "Could not create the note. Tap /create to try again.";
      return await printResult(ctx, await createNoteFromInstructions(ctx, text));
    }
    if (calendar.consumeEventCreation(owner)) {
      fallback = "Could not add the calendar event. Tap /add_event to try again.";
      return await printResult(ctx, await addEventFromDescription(ctx, text));
    }

    await ctx.api.sendChatAction({ chat_id: ctx.chatId, action: "typing" });
    const response = await gemini.askAi(text);
    await replyText(ctx, response.output_text || "I couldn't generate a reply.");
  } catch (error) {
    await reportError(ctx, error, fallback);
  }
});

bot.catch((error) => console.error("Bot error:", error));

// 8. Startup

export async function registerBotCommands() {
  return bot.api.setMyCommands({ commands: COMMANDS }, startupController.signal);
}

export function stopBot() {
  stoppingBot = true;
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
