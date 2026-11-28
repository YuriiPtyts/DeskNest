import "dotenv/config"
import * as gemini from "./gemini.js";
import { Bot } from "node-telegram-bot-api";
import { run } from "node-telegram-bot-api/node";
import * as note from "./note.js";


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
  await ctx.reply({
    text: "Welcome to DeskNest!\n/create — create a note\n/read — choose a note to read\n/delete — choose a note to delete\n/help — explain all commands\n\nOr send a message to chat with AI.",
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
  if (!requirements) {
    await ctx.reply({ text: "Usage: /create <what to write about>" });
    return;
  }

  try {
    await ctx.api.sendChatAction({
          chat_id: ctx.message.chat.id,
          action: "typing",
        });

    const response = await gemini.makeNoteWithAi(requirements);
    const {title, pathOfNote} = await note.createNote(response);
    
    await ctx.reply({  text: `The location of note is ${pathOfNote}.\nIts title is ${title}` });

  } catch (error) {
    console.error("Something failed:", error.message);
    await ctx.reply({ text: "Please try again in a moment." });
  }
  
});


// Render the messages and optional updated keyboard returned by note.js.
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
  if (!data?.startsWith("notes:")) return next();

  try {
    await ctx.answerCallbackQuery();
    const result = await note.handleNoteCallback(data, {
      chatId: ctx.chatId,
      userId: ctx.from?.id,
    });
    await printNoteResult(ctx, result);
  } catch (error) {
    await reportNoteError(ctx, error);
  }
});

bot.on("message", async (ctx) => {   //ctx = context
  if (!ctx.message?.text) return; // Skip photos, stickers, and other non-text messages.

  try {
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
    console.error("AI request failed:", error.message);
    await ctx.reply({ text: "Please try again in a moment." });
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
      { command: "create", description: "Create an AI note: /create instructions" },
      { command: "read", description: "Choose a note to read, or filter by title" },
      { command: "delete", description: "Choose a note to delete, or filter by title" },
    ],
  });
}

export async function runBot() {
  await registerBotCommands();
  await run(bot);
}
