import { execFile } from "node:child_process";
import { readFile, statfs } from "node:fs/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const errorMarkers = ["Bot startup failed:", "Bot error:", "Calendar request failed:",
  "Notes index sync failed:", "Notes watcher failed:"];

export async function collectPiHealth({ root, serverUrl, journalCursor, signal,
  command = exec, read = readFile, disk = statfs, request = fetch }) {
  const unavailable = [];
  const run = (name, args) => command(name, args, { timeout: 5000, maxBuffer: 1024 * 1024, signal });
  const attempt = async (label, action) => {
    try { return await action(); }
    catch { unavailable.push(label); return null; }
  };
  const [bootId, flags, temperature, free, service, http, connectivity, journal] = await Promise.all([
    attempt("boot identity", async () => {
      const value = (await read("/proc/sys/kernel/random/boot_id", "utf8")).trim();
      if (!/^[a-f0-9-]{36}$/i.test(value)) throw new Error("Invalid boot identity");
      return value;
    }),
    attempt("firmware voltage/throttle sensor", async () => {
      const { stdout } = await run("vcgencmd", ["get_throttled"]);
      const match = /^throttled=(0x[a-f0-9]+)\s*$/i.exec(stdout.trim());
      const value = match ? Number.parseInt(match[1], 16) : NaN;
      if (!Number.isSafeInteger(value) || value < 0 || value > 0xFFFFFFFF) throw new Error("Invalid throttle flags");
      return value;
    }),
    attempt("temperature sensor", async () => {
      const text = (await read("/sys/class/thermal/thermal_zone0/temp", "utf8")).trim();
      const value = /^\d+$/.test(text) ? Number(text) / 1000 : NaN;
      if (!Number.isFinite(value) || value < 0 || value > 150) throw new Error("Invalid temperature");
      return value;
    }),
    attempt("disk capacity", async () => {
      const info = await disk(root);
      if (!Number.isFinite(info.blocks) || info.blocks <= 0 || !Number.isFinite(info.bavail) || info.bavail < 0 || info.bavail > info.blocks) {
        throw new Error("Invalid disk capacity");
      }
      return info.bavail / info.blocks;
    }),
    attempt("DeskNest service status", async () => {
      const { stdout } = await run("systemctl", ["show", "desknest.service", "--property=ActiveState,SubState,NRestarts"]);
      const values = Object.fromEntries(stdout.trim().split("\n").map((line) => line.split("=")));
      if (!values.ActiveState || !values.SubState || !/^\d+$/.test(values.NRestarts)) throw new Error("Invalid service status");
      return { running: values.ActiveState === "active" && values.SubState === "running", restarts: Number(values.NRestarts) };
    }),
    (async () => {
      try {
        const response = await request(serverUrl, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000) });
        const body = await response.json();
        return response.ok && typeof body?.available === "boolean" && Number.isFinite(body.level) && body.level >= 0 && body.level <= 1;
      } catch { return false; }
    })(),
    (async () => {
      try {
        const response = await request("https://api.telegram.org", { method: "HEAD", redirect: "manual",
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000) });
        return response.status >= 200 && response.status < 500;
      } catch { return false; }
    })(),
    attempt("DeskNest journal", async () => {
      const args = ["--unit=desknest.service", "--no-pager", "--output=json", "--lines=100"];
      let output;
      try { output = await run("journalctl", [...args, journalCursor ? `--after-cursor=${journalCursor}` : "--since=2 minutes ago"]); }
      catch (error) {
        if (!journalCursor) throw error;
        output = await run("journalctl", [...args, "--since=2 minutes ago"]);
      }
      if (/not seeing messages|permission denied|no journal files were found/i.test(output.stderr || "")) throw new Error("Journal access unavailable");
      let cursor = journalCursor, errors = 0;
      for (const line of output.stdout.split("\n")) {
        if (!line.trim() || line.startsWith("-- ")) continue;
        const entry = JSON.parse(line);
        if (typeof entry.__CURSOR === "string") cursor = entry.__CURSOR;
        if (typeof entry.MESSAGE === "string" && errorMarkers.some((marker) => entry.MESSAGE.startsWith(marker))) errors++;
      }
      return { cursor, errors };
    }),
  ]);
  const flag = (bit) => flags === null ? null : Boolean(flags & (1 << bit));
  return {
    bootId, throttleFlags: flags, restarts: service?.restarts ?? null,
    journalCursor: journal?.cursor ?? journalCursor, errors: journal?.errors ?? 0,
    checks: {
      voltage: { active: flag(0), message: "Undervoltage detected. Check the Pi power supply and cable.", recovery: "Supply voltage returned to normal." },
      frequency: { active: flag(1), message: "CPU frequency is being limited by the firmware.", recovery: "CPU frequency limiting cleared." },
      throttling: { active: flag(2), message: "CPU throttling detected. Check power and cooling.", recovery: "CPU throttling cleared." },
      temperatureLimit: { active: flag(3), message: "The firmware temperature limit is active. Check cooling.", recovery: "The firmware temperature limit cleared." },
      temperature: { active: temperature === null ? null : temperature >= 80, threshold: 2,
        message: `Pi CPU temperature is high (${temperature?.toFixed(1)} °C; limit 80 °C).`, recovery: "Pi CPU temperature fell below 80 °C." },
      disk: { active: free === null ? null : free < 0.1, threshold: 2,
        message: `Pi project disk is nearly full (${free === null ? "unknown" : (free * 100).toFixed(1)}% available).`, recovery: "Pi project disk has at least 10% space available again." },
      service: { active: service === null ? null : !service.running, threshold: 2,
        message: "DeskNest systemd service is not running. Check systemctl status desknest.", recovery: "DeskNest systemd service is running again." },
      http: { active: !http, threshold: 2, message: "DeskNest HTTP health endpoint is unavailable. The service may be stuck or unable to bind its address.", recovery: "DeskNest HTTP health endpoint recovered." },
      connectivity: { active: !connectivity, threshold: 2,
        message: "Pi could not reach Telegram over HTTPS. Network or Telegram may be unavailable; this alert may arrive after connectivity returns.", recovery: "Pi can reach Telegram over HTTPS again." },
      probes: { active: unavailable.length > 0, threshold: 2,
        message: "Health checks unavailable: " + unavailable.join(", ") + ". Check monitoring tools and permissions.", recovery: "All Pi health checks are available again." },
    },
  };
}
