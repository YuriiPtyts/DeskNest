import "dotenv/config";
import { mkdir, readFile, readdir, unlink, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Relative settings resolve against the project, consistently under systemd too.
const projectDirectory = fileURLToPath(new URL("../", import.meta.url));
const notesDirectory = resolve(projectDirectory, process.env.NOTES_DIRECTORY || "notes");

export function getNotesDirectory() {
  return notesDirectory;
}

export async function ensureNotesDirectory() {
  await mkdir(notesDirectory, { recursive: true });
}

export async function listNoteFiles() {
  const entries = await readdir(notesDirectory, { withFileTypes: true });
  return entries.filter((entry) => entry.isFile() && !entry.name.startsWith(".") && /\.md$/i.test(entry.name))
    .map((entry) => entry.name);
}

function getNotePath(filename) {
  // Accept a note name, rather than a path into another directory.
  if (
    typeof filename !== "string" ||
    !filename.trim() ||
    filename === "." ||
    filename === ".." ||
    basename(filename) !== filename ||
    /[\\\0\r\n]/.test(filename)
  ) {
    throw new Error("Provide a note filename, such as meeting.md, without directories.");
  }

  const name = /\.md$/i.test(filename) ? filename : `${filename}.md`;
  return join(notesDirectory, name);
}

// Create a Markdown note, or replace the contents of an existing one.
// Return its full path so the caller can report where it was saved.
export async function writeNote(filename, content) {
  const path = getNotePath(filename);
  if (typeof content !== "string") {
    throw new TypeError("Note content must be a string.");
  }

  await ensureNotesDirectory();
  await writeFile(path, content, "utf8");
  return path;
}

// Return the note's text. A missing note throws an error with code ENOENT.
export async function readNote(filename) {
  return readFile(getNotePath(filename), "utf8");
}

// Delete a note. A missing note throws an error with code ENOENT.
export async function deleteNote(filename) {
  return unlink(getNotePath(filename));
}
