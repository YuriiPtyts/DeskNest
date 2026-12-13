import { execFile } from "node:child_process";
import { cp, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";

const execFileAsync = promisify(execFile);

test("synced Markdown imports, edits, renames, and deletions update local metadata", async () => {
  const directory = await mkdtemp(join(tmpdir(), "desknest-note-sync-"));
  try {
    await cp(new URL("../app", import.meta.url), join(directory, "app"), { recursive: true });
    await cp(new URL("../package.json", import.meta.url), join(directory, "package.json"));
    await symlink(fileURLToPath(new URL("../node_modules", import.meta.url)), join(directory, "node_modules"), "dir");
    const vault = join(directory, "Obsidian Notes");
    const script = `
      import assert from "node:assert/strict";
      import { access, mkdir, rename, unlink, writeFile } from "node:fs/promises";
      import { join } from "node:path";
      import { setTimeout as delay } from "node:timers/promises";
      import Database from "better-sqlite3";
      const vault = process.env.NOTES_DIRECTORY;
      await mkdir(join(vault, ".obsidian"), { recursive: true });
      await writeFile(join(vault, "Imported Note.md"), "---\\ntags: [test]\\n---\\n# Imported Title\\n\\nПривіт");
      await writeFile(join(vault, "Filename Note.md"), "Plain text without a heading.");
      await writeFile(join(vault, ".hidden.md"), "# Ignore this file");
      await writeFile(join(vault, "Attachment.txt"), "Not a Markdown note.");
      const note = await import(${JSON.stringify(pathToFileURL(join(directory, "app/note.js")).href)});
      const files = await import(${JSON.stringify(pathToFileURL(join(directory, "app/fs.js")).href)});
      const db = new Database("desknest.db");
      const byFilename = (filename) => db.prepare("SELECT * FROM notes WHERE filename = ?").get(filename);
      const count = () => db.prepare("SELECT count(*) AS count FROM notes").get().count;
      const waitFor = async (condition) => {
        const deadline = Date.now() + 5000;
        while (!condition()) {
          if (Date.now() >= deadline) throw new Error("Notes watcher did not apply the filesystem change");
          await delay(40);
        }
      };
      try {
        assert.equal(files.getNotesDirectory(), vault);
        const imported = await note.syncNotes();
        assert.equal(imported.added, 2);
        assert.equal(imported.total, 2);
        assert.equal(byFilename("Imported Note.md").title, "Imported Title");
        assert.equal(byFilename("Filename Note.md").title, "Filename Note");
        assert.equal(count(), 2);
        const stableId = byFilename("Imported Note.md").id;

        const created = await note.createNote({ output_text: "# Created Note\\n\\nSaved from the bot." });
        assert.ok(created.pathOfNote.startsWith(vault));
        assert.equal((await note.syncNotes({ force: true })).total, 3);
        assert.equal(db.prepare("SELECT count(*) AS count FROM notes WHERE filename = ?").get(created.pathOfNote.split("/").at(-1)).count, 1);

        // Creation and reconciliation must agree before the first watcher scan.
        for (const [content, title] of [
          ["---\\ntags: [test]\\n---\\n# Frontmatter Title\\n\\nBody", "Frontmatter Title"],
          ["\\uFEFF\\r\\n# Unicode Привіт ###\\r\\nBody", "Unicode Привіт"],
          ["\\n\\nPlain first line\\nBody", "Plain first line"],
        ]) {
          const result = await note.createNote({ output_text: content });
          assert.equal(result.title, title);
          const filename = result.pathOfNote.split("/").at(-1);
          const before = byFilename(filename);
          assert.equal(before.title, title);
          await note.syncNotes({ force: true });
          assert.equal(byFilename(filename).title, title);
          assert.equal(byFilename(filename).id, before.id);
          await note.deleteNote("id:" + before.id);
        }

        await note.startNoteSync();
        await note.startNoteSync(); // Starting twice must not duplicate watchers.
        await writeFile(join(vault, "Imported Note.md"), "# Changed Title\\n\\nEdited from Obsidian.");
        await waitFor(() => byFilename("Imported Note.md")?.title === "Changed Title");
        assert.equal(byFilename("Imported Note.md").id, stableId);
        assert.ok((await note.readNote("Changed Title")).content.includes("Edited from Obsidian"));

        await rename(join(vault, "Filename Note.md"), join(vault, "Renamed Note.md"));
        await waitFor(() => byFilename("Renamed Note.md")?.title === "Renamed Note" && !byFilename("Filename Note.md"));
        await unlink(join(vault, "Imported Note.md"));
        await waitFor(() => !byFilename("Imported Note.md"));

        await Promise.all([
          note.createNote({ output_text: "# Concurrent Note\\n\\nCreated while indexing." }),
          note.syncNotes(),
          note.syncNotes({ force: true }),
        ]);
        await note.syncNotes({ force: true });
        assert.equal(db.prepare("SELECT count(*) AS count FROM notes WHERE title = ?").get("Concurrent Note").count, 1);
        const deleted = await note.deleteNote("Created Note");
        assert.ok(deleted);
        await assert.rejects(access(created.pathOfNote), { code: "ENOENT" });
        assert.equal(byFilename(deleted.filename), undefined);
        assert.ok((await note.syncNotesCommand()).messages[0].text.includes("Notes index refreshed"));

        // An unavailable sync directory must not erase the existing database.
        note.stopNoteSync();
        await note.syncNotes();
        const beforeOutage = count();
        await rename(vault, vault + " offline");
        const owner = { chatId: 77, userId: 7 };
        const prompt = note.beginNoteCreation(owner).messages[0];
        const back = prompt.reply_markup.inline_keyboard[0][0].callback_data;
        assert.ok((await note.handleNoteCallback(back, owner)).edit.text.includes("cancelled"));
        await assert.rejects(note.syncNotes(), { code: "ENOENT" });
        assert.equal(count(), beforeOutage);
        await rename(vault + " offline", vault);
        assert.equal((await note.syncNotes()).total, beforeOutage);
      } finally {
        note.stopNoteSync();
        db.close();
      }
    `;
    await execFileAsync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: directory,
      env: { ...process.env, NOTES_DIRECTORY: vault },
      timeout: 20000,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
