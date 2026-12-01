# Raspberry Pi ↔ Mac ↔ Obsidian notes

```text
Telegram → DeskNest on Pi → Markdown folder
                                ↕ Syncthing (send & receive)
                         Mac: DeskNest Notes vault
                                ↕
                             Obsidian
```

Syncthing transfers note files in both directions. DeskNest watches the local
folder and maintains its SQLite index. Databases and credentials stay outside
the shared folder. Run the bot on the Pi; the Mac needs only Syncthing/Obsidian.

## Folder configuration

- Server: the project's `notes/` directory by default.
- Mac: `~/Documents/DeskNest Notes`, opened as a **separate Obsidian vault**.
- Shared Syncthing folder ID: `desknest-notes` on both devices.
- Mode: **Send & Receive**. Remote edits and deletions propagate both ways.

Set `NOTES_DIRECTORY` in each machine's local `.env`. Relative paths resolve
against the project directory. On the Pi:

```dotenv
NOTES_DIRECTORY=notes
```

On the Mac, use the actual absolute path:

```dotenv
NOTES_DIRECTORY="/Users/YOUR_MAC_USER/Documents/DeskNest Notes"
```

`~` and `$HOME` are not expanded in this setting. Keep machine-specific `.env`
files local rather than copying a Mac path onto the Pi.

## 1. Install the Pi services

From the Pi, after installing project dependencies:

```sh
cd /path/to/DeskNest
bash scripts/install-pi-services.sh
```

Run as your normal user, not `sudo bash`. The script prompts for sudo to install
Syncthing and systemd units. It creates `desknest.service` using the actual
project path and Node executable, and enables both DeskNest and Syncthing at boot.
Stop a manual `npm start` with Ctrl+C first so only one bot process runs.

```sh
systemctl status desknest "syncthing@$(whoami)"
journalctl -u desknest -f
```

## 2. Install Syncthing on the Mac

```sh
brew install syncthing
brew services start syncthing
```

The local control panel is http://127.0.0.1:8384. Use **Actions → Show ID** to
obtain its device ID. To access the Pi control panel from the Mac:

```sh
ssh -L 8385:127.0.0.1:8384 YOUR_PI_USER@YOUR_PI_ADDRESS
```

Open http://127.0.0.1:8385 while that SSH session remains open.

## 3. Pair devices and share the folder

The setup helper registers the peer and shared folder, enables native file
watching with a 60-second rescan, and retains five remote file versions.
Other Syncthing devices/folders are preserved.

Run on the **Mac**, using the Pi's device ID:

```sh
node scripts/configure-notes-sync.mjs \
  --folder "$HOME/Documents/DeskNest Notes" \
  --peer-id PI_DEVICE_ID \
  --peer-address tcp://YOUR_PI_ADDRESS:22000 \
  --peer-name "DeskNest Pi"
```

Run on the **Pi**, using the Mac's device ID:

```sh
node scripts/configure-notes-sync.mjs \
  --folder /absolute/path/to/DeskNest/notes \
  --peer-id MAC_DEVICE_ID \
  --peer-name "DeskNest Mac"
```

The helpers use the locally stored Syncthing API key without printing it.
Device IDs are fingerprints for pairing. Across different networks, use the
Pi's Tailscale address in `--peer-address` with Tailscale active on both devices.

Both sides must show `desknest-notes` as **Up to Date**. `.obsidian` and
`.DS_Store` are ignored. Syncthing manages `.stfolder`, `.stversions`, and
conflict copies; review conflicting edits in Obsidian when needed.

## 4. Open the vault

In Obsidian, choose **Open another vault → Open folder as vault** and select
`~/Documents/DeskNest Notes`.

Files are ordinary Markdown. Edit or rename them normally. Title indexing
prefers a top-level heading outside YAML frontmatter; otherwise human filenames
become titles. Generated `note-...md` files can use their first content line.
Editing a title preserves its database ID; renaming is indexed as a new filename.

## Automatic behavior

- `/create` writes Markdown on the Pi; Syncthing delivers it to the Mac.
- Obsidian edits return to the Pi and refresh the local title/index.
- New Markdown files become available through `/read`.
- Renames and deletions update metadata after synchronization.
- `/delete` removes the file and propagates the deletion to the Mac.
- `/sync_notes` forces a **local index refresh** and reports counts. Syncthing
  handles the actual device-to-device transfer.

DeskNest scans at startup, watches changes with a short debounce, and rescans
every minute as a fallback. Read/delete commands reconcile before acting.
Only **top-level `.md` files** are indexed; Syncthing may transfer nested notes
and attachments, but the bot does not index those.

If the Mac is asleep, files synchronize when it reconnects. The Pi continues
working with its local notes and database.

## Verify

1. Create a note through Telegram and find it in the Mac vault.
2. Edit its `# Heading` in Obsidian; find the changed title through `/read`.
3. Create a Markdown file in Obsidian and read it through Telegram.
4. Delete a test note and confirm removal on both devices.

If files do not arrive, check Syncthing's connection/folder status. If files
arrive but titles are stale, use `/sync_notes` and check the app logs. An
unavailable configured folder does not erase existing metadata during a scan.
