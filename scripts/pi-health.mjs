import "dotenv/config";
import { lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { createPiHealthMonitor, createTelegramNotifier } from "../app/pi-health.js";
import { collectPiHealth } from "../app/pi-health-probes.js";

const root = fileURLToPath(new URL("../", import.meta.url));

export async function runPiHealth({ once = process.argv.includes("--once") } = {}) {
  if (process.platform !== "linux") throw new Error("Run Pi health monitoring on the Linux Raspberry Pi.");
  const recipients = [...new Set((process.env.ALLOWED_TELEGRAM_USER_IDS || "").split(",").map((id) => id.trim()).filter((id) => /^[1-9]\d*$/.test(id)))];
  const seconds = Number(process.env.PI_HEALTH_INTERVAL_SECONDS ?? 30);
  if (!Number.isSafeInteger(seconds) || seconds < 10 || seconds > 3600) throw new Error("Pi health check interval must be 10–3600 seconds.");
  const port = Number(process.env.PORT ?? 3000);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("Configure a valid DeskNest HTTP port.");
  const configuredHost = process.env.HOST || "0.0.0.0";
  const host = configuredHost === "0.0.0.0" ? "127.0.0.1" : configuredHost === "::" ? "::1" : configuredHost;
  const serverUrl = new URL(`http://${host.includes(":") ? `[${host}]` : host}:${port}/audio-level`).href;
  const directory = resolve(process.env.STATE_DIRECTORY || process.env.PI_HEALTH_STATE_DIRECTORY || join(root, ".health"));
  const statePath = join(directory, "state.json");
  const controller = new AbortController();
  const stop = () => controller.abort();
  const monitor = createPiHealthMonitor({
    recipients, hostname: hostname(),
    sample: ({ journalCursor }) => collectPiHealth({ root, serverUrl, journalCursor, signal: controller.signal }),
    notify: createTelegramNotifier({ token: process.env.TELEGRAM_BOT_TOKEN, signal: controller.signal }),
    load: async () => {
      try {
        const info = await lstat(statePath);
        if (info.isSymbolicLink() || !info.isFile() || info.size > 1024 * 1024) throw new Error("Invalid Pi health state file.");
        return JSON.parse(await readFile(statePath, "utf8"));
      } catch (error) {
        if (error.code === "ENOENT") return undefined;
        throw error;
      }
    },
    save: async (state) => {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const temporary = join(directory, `.state-${randomUUID()}.tmp`);
      try {
        const file = await open(temporary, "wx", 0o600);
        try { await file.writeFile(JSON.stringify(state)); await file.sync(); }
        finally { await file.close(); }
        await rename(temporary, statePath);
      } finally {
        await unlink(temporary).catch((error) => { if (error.code !== "ENOENT") throw error; });
      }
    },
  });
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  console.log(`Pi health monitoring: ${recipients.length} allowed recipient(s), ${seconds}s interval.`);
  try {
    do {
      await monitor.check();
      if (once || controller.signal.aborted) break;
      await delay(seconds * 1000, undefined, { signal: controller.signal }).catch((error) => {
        if (error.name !== "AbortError") throw error;
      });
    } while (!controller.signal.aborted);
  } finally {
    controller.abort();
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  runPiHealth().catch(() => {
    console.error("Pi health monitor stopped. Check Linux tools, allowed users, bot credentials, and state-file validity/permissions. No credential values are logged.");
    process.exitCode = 1;
  });
}
