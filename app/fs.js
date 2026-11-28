import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

// Resolve the notes folder relative to this module, not the terminal directory.
const notesDirectory = fileURLToPath(new URL("../notes/", import.meta.url));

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

  await mkdir(notesDirectory, { recursive: true });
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
