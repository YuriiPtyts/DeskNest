import "dotenv/config"
import * as gemini from "./gemini.js";
import { Bot } from "node-telegram-bot-api";
import { run } from "node-telegram-bot-api/node";
import * as note from "./note.js";
import * as calendar from "./calendar.js";


const token = process.env.TELEGRAM_BOT_TOKEN;

const bot = new Bot(token);

// Only these Telegram user IDs can reach commands, AI requests, or note actions.
// Missing or empty configuration denies access to everyone.
const allowedUsers = new Set(
  (process.env.ALLOWED_TELEGRAM_USER_IDS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter((id) => /^[1-9]\d*$/.test(id)),
);

bot.use(async (ctx, next) => {
  if (allowedUsers.has(String(ctx.from?.id))) {
    return next();
  }

  if (ctx.callbackQuery) {
    await ctx.answerCallbackQuery({ text: "Access denied." });
  }
});

bot.command("start", async (ctx) => {
  note.cancelNoteCreation({ chatId: ctx.chatId, userId: ctx.from?.id });
  calendar.cancelEventCreation({ chatId: ctx.chatId, userId: ctx.from?.id });
  await ctx.reply({
    text: "Welcome to DeskNest!\n/create — create a note\n/read — choose a note to read\n/delete — choose a note to delete\n/add_event — add a calendar event\n/delete_event — delete an event\n/change_event — change an event\n/help — explain all commands\n\nOr send a message to chat with AI.",
  });
});

bot.command("help", async (ctx) => {
  await ctx.reply({
    text: [
      "DeskNest commands",
      "",
      "/start — Show the welcome message.",
      "/help — Show this guide.",
      "/status — Show whether the bot is running and its uptime.",
      "",
      "CREATE A NOTE",
      "/create — Ask what the note should contain. Send your instructions next, or tap Back to cancel.",
      "/create <instructions> — Ask AI to write and save a Markdown note.",
      "Example: /create Summarize how OAuth works",
      "",
      "READ NOTES",
      "/read — Show clickable note titles. Tap one to read it.",
      "/read <keyword> — Filter the list by title.",
      "Example: /read OAuth",
      "/read id:12 — Read the note with database ID 12 directly.",
      "",
      "DELETE NOTES",
      "/delete — Show clickable titles. Tapping one deletes its file and database entry.",
      "/delete <keyword> — Filter the deletion list by title.",
      "Example: /delete OAuth",
      "/delete id:12 — Delete the note with database ID 12 directly.",
      "",
      "CALENDAR EVENTS",
      "/add_event — Ask for event details. Send your description next, or tap Back to cancel.",
      "/add_event <description> — Ask AI to prepare an event, check availability, and add it if the time is free.",
      "Example: /add_event Dentist tomorrow at 15:00 for one hour",
      "If the time is booked, the bot returns available gaps instead.",
      "/delete_event — Choose a day, then tap an event to delete it.",
      "/change_event — Choose a day, an event, and a field; describe the change for AI.",
      "You can supply a day directly: /delete_event 2026-12-01 or /change_event today.",
      "Supported day formats: YYYY-MM-DD, today, tomorrow. Calendar lists use Europe/Warsaw time.",
      "Edit fields: title, date/time, description, location. Back returns to the previous step.",
      "",
      "Aliases: /create_note, /read_note, and /delete_note work the same way.",
      "",
      "Lists show 8 notes per page. Use Previous/Next to browse. IDs distinguish notes with identical titles. Lists expire after 30 minutes of inactivity; open the command again to refresh them.",
      "",
      "Notes stay Markdown on disk and appear as plain text in chat.",
      "Send any ordinary text message to chat with AI.",
    ].join("\n"),
  });
});

bot.command("status", async (ctx) => {
  const minutes = Math.floor(process.uptime() / 60);

  await ctx.reply({
    text: `DeskNest is running.\nUptime: ${minutes} minutes.`,
  });
});

bot.command(["create", "create_note"], async (ctx) => {
  if (!ctx.message?.text) return; // Skip photos, stickers, and other non-text messages.
  const requirements = ctx.match.trim();
  try {
    const owner = { chatId: ctx.chatId, userId: ctx.from?.id };
    calendar.cancelEventCreation(owner);
    if (!requirements) {
      await printNoteResult(ctx, note.beginNoteCreation(owner));
      return;
    }
    note.cancelNoteCreation(owner);
    await createNoteFromInstructions(ctx, requirements);
  } catch (error) {
    console.error("Create note failed:", error.message);
    await ctx.reply({ text: "Could not create the note. Tap /create to try again." });
  }
});

async function createNoteFromInstructions(ctx, requirements) {
  await ctx.api.sendChatAction({ chat_id: ctx.chatId, action: "typing" });
  const response = await gemini.makeNoteWithAi(requirements);
  const { title, pathOfNote } = await note.createNote(response);
  await ctx.reply({ text: `The location of note is ${pathOfNote}.\nIts title is ${title}` });
}

bot.command("add_event", async (ctx) => {
  const description = ctx.match.trim();
  try {
    const owner = { chatId: ctx.chatId, userId: ctx.from?.id };
    note.cancelNoteCreation(owner);
    if (!description) {
      await printNoteResult(ctx, calendar.beginEventCreation(owner));
      return;
    }
    calendar.cancelEventCreation(owner);
    await addEventFromDescription(ctx, description);
  } catch (error) {
    console.error("Add event failed:", error.message);
    await ctx.reply({ text: "Could not add the calendar event. Tap /add_event to try again." });
  }
});

async function addEventFromDescription(ctx, description) {
  await ctx.api.sendChatAction({ chat_id: ctx.chatId, action: "typing" });
  const result = await calendar.addNewEvent(description);
  for (let offset = 0; offset < result.length; offset += 4000) {
    await ctx.reply({ text: result.slice(offset, offset + 4000) });
  }
}

bot.command("delete_event", async (ctx) => {
  const owner = { chatId: ctx.chatId, userId: ctx.from?.id };
  note.cancelNoteCreation(owner);
  try {
    const result = await calendar.deleteEventCommand(ctx.match, owner);
    await printNoteResult(ctx, result);
  } catch (error) {
    await reportCalendarError(ctx, error);
  }
});

bot.command("change_event", async (ctx) => {
  const owner = { chatId: ctx.chatId, userId: ctx.from?.id };
  note.cancelNoteCreation(owner);
  try {
    const result = await calendar.changeEventCommand(ctx.match, owner);
    await printNoteResult(ctx, result);
  } catch (error) {
    await reportCalendarError(ctx, error);
  }
});

async function reportCalendarError(ctx, error) {
  console.error("Calendar action failed:", error.message);
  const text = Number(error.code ?? error.status) === 403
    ? "Google denied calendar access. Check your OAuth permissions and refresh token."
    : "Could not complete that calendar action. Try again or open /delete_event or /change_event.";
  await ctx.reply({ text });
}

// Render messages and an optional updated keyboard returned by the data modules.
async function printNoteResult(ctx, result) {
  for (const message of result.messages) {
    await ctx.reply(message);
  }
  if (result.edit) {
    try {
      await ctx.editMessageText(result.edit);
    } catch (error) {
      // Repeated page clicks can return the exact same text and buttons.
      if (!/message is not modified/i.test(error.message)) throw error;
    }
  }
}

async function reportNoteError(ctx, error) {
  console.error("Note action failed:", error.message);
  const text = error.code === "AMBIGUOUS_TITLE"
    ? error.message
    : error.code === "ENOENT"
      ? "The note is listed in the database, but its file is missing."
      : "Could not complete that note action. Please try again.";
  await ctx.reply({ text });
}

bot.command(["read", "read_note"], async (ctx) => {
  try {
    calendar.cancelEventCreation({ chatId: ctx.chatId, userId: ctx.from?.id });
    const result = await note.readNoteCommand(ctx.match, {
      chatId: ctx.chatId,
      userId: ctx.from?.id,
    });
    await printNoteResult(ctx, result);
  } catch (error) {
    await reportNoteError(ctx, error);
  }
});

bot.command(["delete", "delete_note"], async (ctx) => {
  try {
    calendar.cancelEventCreation({ chatId: ctx.chatId, userId: ctx.from?.id });
    const result = await note.deleteNoteCommand(ctx.match, {
      chatId: ctx.chatId,
      userId: ctx.from?.id,
    });
    await printNoteResult(ctx, result);
  } catch (error) {
    await reportNoteError(ctx, error);
  }
});

bot.on("callback_query", async (ctx, next) => {
  const data = ctx.callbackQuery.data;
  const noteCallback = data?.startsWith("notes:");
  const eventCallback = data?.startsWith("calendar:");
  if (!noteCallback && !eventCallback) return next();

  try {
    await ctx.answerCallbackQuery();
    const owner = { chatId: ctx.chatId, userId: ctx.from?.id };
    const result = noteCallback
      ? await note.handleNoteCallback(data, owner)
      : await calendar.handleEventCallback(data, owner);
    await printNoteResult(ctx, result);
  } catch (error) {
    if (eventCallback) await reportCalendarError(ctx, error);
    else await reportNoteError(ctx, error);
  }
});

bot.on("message", async (ctx) => {   //ctx = context
  if (!ctx.message?.text) return; // Skip photos, stickers, and other non-text messages.
  const owner = { chatId: ctx.chatId, userId: ctx.from?.id };
  try {
    const result = await calendar.handleCalendarInput(ctx.message.text, owner);
    if (result) {
      await printNoteResult(ctx, result);
      return;
    }
  } catch (error) {
    await reportCalendarError(ctx, error);
    return;
  }
  const creatingNote = note.consumeNoteCreation(owner);
  const creatingEvent = calendar.consumeEventCreation(owner);

  try {
    if (creatingNote) {
      await createNoteFromInstructions(ctx, ctx.message.text);
      return;
    }
    if (creatingEvent) {
      await addEventFromDescription(ctx, ctx.message.text);
      return;
    }
    await ctx.api.sendChatAction({
          chat_id: ctx.message.chat.id,
          action: "typing",
        });

    const response = await gemini.askAi(ctx.message.text);

    const text = response.output_text || "I couldn't generate a reply.";

    for (let i = 0; i < text.length; i += 4000) {
      await ctx.reply({ text: text.slice(i, i + 4000) });
    }
  } catch (error) {
    console.error(creatingNote ? "Create note failed:" : creatingEvent ? "Add event failed:" : "AI request failed:", error.message);
    await ctx.reply({ text: creatingNote
      ? "Could not create the note. Tap /create to try again."
      : creatingEvent
        ? "Could not add the calendar event. Tap /add_event to try again."
        : "Please try again in a moment." });
  }
});

bot.catch((error) => console.error("Bot error:", error));

// Publish the command menu Telegram shows when the user types '/'.
export async function registerBotCommands() {
  return bot.api.setMyCommands({
    commands: [
      { command: "start", description: "Welcome message and shortcuts" },
      { command: "help", description: "Explain all commands and examples" },
      { command: "status", description: "Check the bot's uptime" },
      { command: "create", description: "Start a note, then send your instructions" },
      { command: "read", description: "Choose a note to read, or filter by title" },
      { command: "delete", description: "Choose a note to delete, or filter by title" },
      { command: "add_event", description: "Start an event, then send the date and details" },
      { command: "delete_event", description: "Choose a day and an event to delete" },
      { command: "change_event", description: "Choose an event and describe what to change" },
    ],
  });
}

export async function runBot() {
  await registerBotCommands();
  await run(bot);
}
