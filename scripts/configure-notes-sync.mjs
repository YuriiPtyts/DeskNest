import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const args = new Map();
for (let index = 2; index < process.argv.length; index += 2) {
  args.set(process.argv[index], process.argv[index + 1]);
}

const directory = args.get("--folder");
const peerId = args.get("--peer-id");
const peerAddress = args.get("--peer-address");
const folderId = "desknest-notes";

if (!directory || !peerId || !/^[A-Z2-7]{7}(?:-[A-Z2-7]{7}){7}$/.test(peerId)) {
  console.error("Usage: node scripts/configure-notes-sync.mjs --folder /absolute/notes/path --peer-id DEVICE-ID [--peer-address tcp://HOST:22000] [--peer-name NAME]");
  process.exitCode = 1;
} else {
  try {
    const { stdout } = await execFileAsync("syncthing", ["cli", "config", "dump-json"], { maxBuffer: 4 * 1024 * 1024 });
    const config = JSON.parse(stdout);
    const apiKey = config.gui.apiKey ?? config.gui.apikey;
    const address = config.gui.address.replace(/^0\.0\.0\.0:/, "127.0.0.1:");
    const base = `${config.gui.useTLS ? "https" : "http"}://${address}`;
    const request = async (method, path, body) => {
      const response = await fetch(base + path, {
        method,
        headers: { "X-API-Key": apiKey, "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw new Error(`Syncthing ${method} ${path} failed: HTTP ${response.status}`);
      const text = await response.text();
      return text ? JSON.parse(text) : null;
    };

    const { myID } = await request("GET", "/rest/system/status");
    const existingPeer = config.devices.find((device) => device.deviceID === peerId);
    const peer = existingPeer ?? await request("GET", "/rest/config/defaults/device");
    peer.deviceID = peerId;
    if (!existingPeer) peer.name = args.get("--peer-name") || "DeskNest peer";
    peer.addresses = [...new Set([...(peer.addresses ?? ["dynamic"]), ...(peerAddress ? [peerAddress] : [])])];
    await request("PUT", `/rest/config/devices/${peerId}`, peer);

    const path = resolve(directory);
    await mkdir(path, { recursive: true });
    const existingFolder = config.folders.find((folder) => folder.id === folderId);
    if (existingFolder && resolve(existingFolder.path) !== path) {
      throw new Error("The desknest-notes folder already points somewhere else. Move it deliberately before reconfiguring.");
    }
    const folder = existingFolder ?? await request("GET", "/rest/config/defaults/folder");
    Object.assign(folder, {
      id: folderId, label: "DeskNest Notes", path, type: "sendreceive",
      rescanIntervalS: 60, fsWatcherEnabled: true, fsWatcherDelayS: 2,
      versioning: { ...folder.versioning, type: "simple", params: { keep: "5" } },
    });
    for (const deviceID of [myID, peerId]) {
      if (!folder.devices.some((device) => device.deviceID === deviceID)) folder.devices.push({ deviceID });
    }
    await request("PUT", `/rest/config/folders/${folderId}`, folder);

    const previousIgnores = await request("GET", `/rest/db/ignores?folder=${folderId}`);
    await request("POST", `/rest/db/ignores?folder=${folderId}`, {
      ignore: [...new Set([...(previousIgnores.ignore ?? []), ".obsidian", ".DS_Store"])],
    });
    console.log(JSON.stringify({ deviceId: myID, folderId, path, peerId, type: "sendreceive" }, null, 2));
  } catch (error) {
    console.error("Syncthing setup failed:", error.message);
    process.exitCode = 1;
  }
}
