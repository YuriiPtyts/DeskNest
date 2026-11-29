import Database from "better-sqlite3";
import removeMarkdown from "remove-markdown";
import { randomBytes, randomUUID } from "node:crypto";
import {
  writeNote,
  readNote as readNoteFile,
  deleteNote as deleteNoteFile,
} from "./fs.js";

const db = new Database("desknest.db");

// Improve read/write concurrency.
db.pragma("journal_mode = WAL");

// Create a table.
db.exec(`
  CREATE TABLE IF NOT EXISTS notes (
    id INTEGER PRIMARY KEY,
    title TEXT NOT NULL,
    filename TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  )
`);

// Use JavaScript's Unicode case folding for consistent title searches.
db.function("note_title", { deterministic: true }, (title) => normalizeTitle(title).toLowerCase());

// // Insert a record.
// const result = db.prepare(`
//   INSERT INTO notes (title, filename)
//   VALUES (?, ?)
// `).run("Meeting", "meeting.md");

// Read records.
export async function createNote(response){
  const text = response.output_text;
  if (typeof text !== "string" || !text.trim()) {
    throw new Error("The AI returned an empty note.");
  }
  const newline = text.indexOf("\n");
  
  const title = normalizeTitle(newline === -1 ? text : text.slice(0, newline)) || "Untitled";
  const noteName = `note-${Date.now()}-${randomUUID()}.md`;
  
  const pathOfNote = await writeNote(
    noteName,
    response.output_text,
  );
  
  db.prepare(`
      INSERT INTO notes (title, filename)
      VALUES (?, ?)
    `).run(title, noteName);
  
  return { title, pathOfNote };
}

// Strip a Markdown heading marker so users can search by the readable title.
function normalizeTitle(title) {
  return title.trim().replace(/^#+\s*/, "").trim();
}

// Accept a full title or id:123 when several notes have the same title.
function findNote(selector) {
  const value = selector.trim();
  const id = /^id:([1-9]\d*)$/i.exec(value);
  if (id) {
    return db.prepare("SELECT * FROM notes WHERE id = ?").get(id[1]) ?? null;
  }

  const matches = db.prepare(`
    SELECT * FROM notes
    WHERE note_title(title) = ?
    ORDER BY id
    LIMIT 2
  `).all(normalizeTitle(value).toLowerCase());

  if (matches.length > 1) {
    const error = new Error(
      `Several notes have that title. Use ${matches.map((note) => `id:${note.id}`).join(" or ")} instead of the title.`,
    );
    error.code = "AMBIGUOUS_TITLE";
    throw error;
  }

  return matches[0] ?? null;
}

// Return one small page of matching titles, without loading note contents.
export function listNotes(search = "", page = 0) {
  const pageSize = 8;
  const query = normalizeTitle(search).toLowerCase();
  const total = db.prepare(`
    SELECT count(*) AS total FROM notes WHERE instr(note_title(title), ?) > 0
  `).get(query).total;
  const pages = Math.ceil(total / pageSize);
  const requestedPage = Number.isSafeInteger(page) ? page : 0;
  const currentPage = Math.max(0, Math.min(requestedPage, Math.max(0, pages - 1)));
  const notes = db.prepare(`
    SELECT id, title, filename, created_at FROM notes
    WHERE instr(note_title(title), ?) > 0
    ORDER BY note_title(title), id
    LIMIT ? OFFSET ?
  `).all(query, pageSize, currentPage * pageSize);

  return { notes, total, page: currentPage, pages };
}

// Return note metadata and Markdown content, or null if no title/ID matches.
export async function readNote(selector) {
  const savedNote = findNote(selector);
  if (!savedNote) return null;

  const content = await readNoteFile(savedNote.filename);
  return { ...savedNote, content };
}

// Remove the file first, then its database entry. Other file errors retain the row.
export async function deleteNote(selector, expectedFilename) {
  const savedNote = findNote(selector);
  if (!savedNote) return null;
  // An old button must not delete a new note that reused a removed row's ID.
  if (expectedFilename !== undefined && savedNote.filename !== expectedFilename) return null;

  try {
    await deleteNoteFile(savedNote.filename);
  } catch (error) {
    // Still clean up a stale database entry if the file was already removed.
    if (error.code !== "ENOENT") throw error;
  }

  db.prepare("DELETE FROM notes WHERE id = ? AND filename = ?").run(savedNote.id, savedNote.filename);
  return savedNote;
}

// Remove Markdown presentation while keeping readable text and paragraphs.
// Obsidian [[Page|Label]] links become their label; [[Page]] becomes Page.
export function toPlainText(markdown) {
  if (typeof markdown !== "string") {
    throw new TypeError("Markdown content must be a string.");
  }

  const text = markdown
    .replace(/\r\n?/g, "\n")
    .replace(/!?\[\[([^\]\n]+)\]\]/g, (_, link) => link.split("|").at(-1));

  return removeMarkdown(text, { useImgAltText: true, throwError: true })
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Commands return reply data; only bot.js communicates with Telegram.
const pickers = new Map();
const pendingCreations = new Map();
const PICKER_LIFETIME = 30 * 60 * 1000;
const MAX_PICKERS = 100;

function creationKey(owner) {
  return `${owner.chatId}:${owner.userId}`;
}

// Wait for this user's next text message, with a Back button to leave the flow.
export function beginNoteCreation(owner) {
  for (const [key, pending] of pendingCreations) {
    if (pending.expiresAt <= Date.now()) pendingCreations.delete(key);
  }
  const key = creationKey(owner);
  pendingCreations.delete(key);
  if (pendingCreations.size >= MAX_PICKERS) {
    pendingCreations.delete(pendingCreations.keys().next().value);
  }

  const token = randomBytes(6).toString("hex");
  pendingCreations.set(key, { token, expiresAt: Date.now() + PICKER_LIFETIME });
  return {
    messages: [{
      text: "What should your note contain?\nSend your instructions, or tap Back to cancel.",
      reply_markup: { inline_keyboard: [[{
        text: "‹ Back",
        callback_data: `notes:create:back:${token}`,
      }]] },
    }],
  };
}

// Consume the pending prompt before starting AI work so it handles one message.
export function consumeNoteCreation(owner) {
  const key = creationKey(owner);
  const pending = pendingCreations.get(key);
  pendingCreations.delete(key);
  return Boolean(pending && pending.expiresAt > Date.now());
}

// Optional tokens prevent a Back button from an older prompt cancelling a new one.
export function cancelNoteCreation(owner, token) {
  const key = creationKey(owner);
  const pending = pendingCreations.get(key);
  if (!pending || (token !== undefined && pending.token !== token)) return false;
  pendingCreations.delete(key);
  return pending.expiresAt > Date.now();
}

function shorten(text, limit = 55) {
  const characters = Array.from(text.replace(/\s+/g, " ").trim());
  return characters.length > limit
    ? characters.slice(0, limit - 1).join("") + "…"
    : characters.join("");
}

function textResult(text) {
  return { messages: [{ text }] };
}

async function readResult(selector, expectedFilename) {
  const savedNote = await readNote(selector);
  if (!savedNote || (expectedFilename !== undefined && savedNote.filename !== expectedFilename)) {
    return null;
  }

  const content = toPlainText(savedNote.content) || "This note is empty.";
  const messages = [];
  for (let offset = 0; offset < content.length;) {
    let end = Math.min(offset + 4000, content.length);
    const last = content.charCodeAt(end - 1);
    if (end < content.length && last >= 0xD800 && last <= 0xDBFF) end--;
    messages.push({ text: content.slice(offset, end) });
    offset = end;
  }
  return { messages };
}

function prunePickers() {
  for (const [token, picker] of pickers) {
    if (picker.expiresAt <= Date.now() && !picker.busy) pickers.delete(token);
  }
  while (pickers.size >= MAX_PICKERS) {
    const oldest = Array.from(pickers).find(([, picker]) => !picker.busy);
    if (!oldest) return false;
    pickers.delete(oldest[0]);
  }
  return true;
}

function buildPicker(token, requestedPage) {
  const picker = pickers.get(token);
  const result = listNotes(picker.search, requestedPage);
  picker.page = result.page;
  picker.visibleNotes = new Map(result.notes.map((savedNote) => [String(savedNote.id), savedNote.filename]));

  let text;
  if (!result.total) {
    text = picker.search
      ? `No notes match “${shorten(picker.search)}”.`
      : "No notes available. Create one with /create <what to write about>.";
  } else {
    text = `Choose a note to ${picker.action}:`;
    if (picker.search) text += `\nTitle contains: ${shorten(picker.search)}`;
    text += `\nPage ${result.page + 1}/${result.pages} · ${result.total} notes`;
    if (picker.action === "delete") text += "\nTap a title to delete that note.";
  }

  const keyboard = result.notes.map((savedNote) => [{
    text: `${picker.action === "delete" ? "🗑 " : ""}${shorten(savedNote.title)} · #${savedNote.id}`,
    callback_data: `notes:${token}:select:${savedNote.id}`,
  }]);
  const navigation = [];
  if (result.page > 0) navigation.push({
    text: "‹ Previous",
    callback_data: `notes:${token}:page:${result.page - 1}`,
  });
  if (result.page + 1 < result.pages) navigation.push({
    text: "Next ›",
    callback_data: `notes:${token}:page:${result.page + 1}`,
  });
  if (navigation.length) keyboard.push(navigation);

  return { text, reply_markup: { inline_keyboard: keyboard } };
}

function openPicker(action, search, owner) {
  if (!prunePickers()) return textResult("Please try again in a moment.");

  const token = randomBytes(6).toString("hex");
  pickers.set(token, {
    action,
    search,
    page: 0,
    chatId: owner.chatId,
    userId: owner.userId,
    expiresAt: Date.now() + PICKER_LIFETIME,
    busy: false,
  });
  try {
    return { messages: [buildPicker(token, 0)] };
  } catch (error) {
    pickers.delete(token);
    throw error;
  }
}

export async function readNoteCommand(input, owner) {
  cancelNoteCreation(owner);
  const selector = input.trim();
  if (/^id:[1-9]\d*$/i.test(selector)) {
    return await readResult(selector) ?? textResult("That note no longer exists.");
  }
  return openPicker("read", selector, owner);
}

export async function deleteNoteCommand(input, owner) {
  cancelNoteCreation(owner);
  const selector = input.trim();
  if (/^id:[1-9]\d*$/i.test(selector)) {
    const deletedNote = await deleteNote(selector);
    return textResult(deletedNote
      ? `Deleted note: ${deletedNote.title}`
      : "That note no longer exists.");
  }
  return openPicker("delete", selector, owner);
}

// Parse a clicked button, perform the action, and return messages/page updates.
export async function handleNoteCallback(data, owner) {
  const back = /^notes:create:back:([a-f0-9]{12})$/.exec(data);
  if (back) {
    if (!cancelNoteCreation(owner, back[1])) {
      return textResult("This creation prompt is no longer active for you. Use /create to start again.");
    }
    return {
      messages: [],
      edit: {
        text: "Note creation cancelled.\n\n/create — create a note\n/read — read a note\n/delete — delete a note\n/add_event — add a calendar event\n/delete_event — delete an event\n/change_event — change an event\n/help — all commands\n\nOr send a message to chat with AI.",
        reply_markup: { inline_keyboard: [] },
      },
    };
  }

  const match = /^notes:([a-f0-9]{12}):(page|select):(\d+)$/.exec(data);
  const picker = match ? pickers.get(match[1]) : undefined;
  if (!picker || picker.expiresAt <= Date.now()) {
    if (match) pickers.delete(match[1]);
    return textResult("This list expired. Open /read or /delete again.");
  }
  if (picker.chatId !== owner.chatId || picker.userId !== owner.userId) {
    return textResult("Open your own list with /read or /delete.");
  }
  if (picker.busy) return textResult("Please wait for the current action.");

  picker.busy = true;
  try {
    picker.expiresAt = Date.now() + PICKER_LIFETIME;
    const [, token, operation, rawValue] = match;
    if (operation === "page") {
      return { messages: [], edit: buildPicker(token, Number(rawValue)) };
    }
    if (!picker.visibleNotes.has(rawValue)) {
      return {
        ...textResult("This list changed. Please choose from the updated titles."),
        edit: buildPicker(token, picker.page),
      };
    }
    const filename = picker.visibleNotes.get(rawValue);
    if (picker.action === "read") {
      const result = await readResult(`id:${rawValue}`, filename);
      return result ?? {
        ...textResult("That note no longer exists."),
        edit: buildPicker(token, picker.page),
      };
    }

    const deletedNote = await deleteNote(`id:${rawValue}`, filename);
    return {
      ...textResult(deletedNote
        ? `Deleted note: ${deletedNote.title}`
        : "That note no longer exists."),
      edit: buildPicker(token, picker.page),
    };
  } finally {
    picker.busy = false;
  }
}
