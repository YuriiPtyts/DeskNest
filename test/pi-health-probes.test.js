import assert from "node:assert/strict";
import { test } from "node:test";
import { collectPiHealth } from "../app/pi-health-probes.js";

const bootId = "12345678-1234-1234-1234-123456789abc";
function probes(overrides = {}) {
  return {
    root: "/synthetic/project", serverUrl: "http://127.0.0.1:3000/audio-level", journalCursor: "previous-cursor",
    command: async (name, args, options) => {
      assert.ok(options.timeout <= 5000);
      if (name === "vcgencmd") return { stdout: "throttled=0x50005\n" };
      if (name === "systemctl") return { stdout: "ActiveState=active\nSubState=running\nNRestarts=2\n" };
      if (name === "journalctl") {
        assert.ok(args.includes("--after-cursor=previous-cursor"));
        return { stdout: [
          { __CURSOR: "a", MESSAGE: "Server: running" },
          { __CURSOR: "b", MESSAGE: "Calendar request failed: synthetic private event details" },
          { __CURSOR: "c", MESSAGE: "Notes index sync failed: synthetic private note title" },
          { __CURSOR: "d", MESSAGE: "Bot action failed: expected invalid user input" },
        ].map((line) => JSON.stringify(line)).join("\n") };
      }
      throw new Error("Unexpected command");
    },
    read: async (path) => path.endsWith("boot_id") ? bootId + "\n" : "81000\n",
    disk: async () => ({ blocks: 1000, bavail: 50 }),
    request: async () => Response.json({ available: false, level: 0 }),
    ...overrides,
  };
}

test("Pi probes read voltage flags, temperature, free disk, service and sanitized journal counts", async () => {
  const result = await collectPiHealth(probes());
  assert.equal(result.bootId, bootId);
  assert.equal(result.throttleFlags, 0x50005);
  assert.equal(result.checks.voltage.active, true);
  assert.equal(result.checks.throttling.active, true);
  assert.equal(result.checks.temperature.active, true);
  assert.equal(result.checks.disk.active, true);
  assert.equal(result.checks.service.active, false);
  assert.equal(result.checks.http.active, false);
  assert.equal(result.checks.connectivity.active, false);
  assert.equal(result.restarts, 2);
  assert.equal(result.errors, 2);
  assert.equal(result.journalCursor, "d");
  assert.ok(!JSON.stringify(result).includes("synthetic private"));
});

test("missing tools, invalid readings and permissions are unknown, not invented healthy readings", async () => {
  const result = await collectPiHealth(probes({
    command: async () => { throw new Error("private stderr, command missing or permission denied"); },
    read: async () => "not a sensor value",
    disk: async () => ({ blocks: 0, bavail: 0 }),
    request: async () => { throw new Error("connection failed"); },
  }));
  assert.equal(result.bootId, null);
  assert.equal(result.throttleFlags, null);
  for (const key of ["voltage", "throttling", "temperature", "disk", "service"]) assert.equal(result.checks[key].active, null);
  assert.equal(result.checks.http.active, true);
  assert.equal(result.checks.connectivity.active, true);
  assert.equal(result.checks.probes.active, true);
  assert.ok(!JSON.stringify(result).includes("private stderr"));
});

test("a rotated journal cursor falls back to a bounded recent read without relaying raw log text", async () => {
  const defaults = probes();
  let attempts = 0;
  const result = await collectPiHealth(probes({ command: async (name, args, options) => {
    if (name !== "journalctl") return defaults.command(name, args, options);
    attempts++;
    if (attempts === 1) throw new Error("Failed to seek to cursor");
    assert.ok(args.includes("--since=2 minutes ago"));
    return { stdout: JSON.stringify({ __CURSOR: "new", MESSAGE: "Bot error: private data" }) };
  } }));
  assert.equal(attempts, 2);
  assert.equal(result.errors, 1);
  assert.equal(result.journalCursor, "new");
  assert.ok(!JSON.stringify(result).includes("private data"));
});

test("Telegram connectivity uses a bounded public HEAD without credentials or a second poller", async () => {
  const calls = [];
  const result = await collectPiHealth(probes({ request: async (url, options) => {
    calls.push({ url, options });
    if (url === "https://api.telegram.org") return new Response(null, { status: 302 });
    throw new Error("local server not listening");
  } }));
  assert.equal(result.checks.http.active, true);
  assert.equal(result.checks.connectivity.active, false);
  const telegram = calls.find(({ url }) => url === "https://api.telegram.org");
  assert.equal(telegram.options.method, "HEAD");
  assert.equal(telegram.options.redirect, "manual");
  assert.ok(telegram.options.signal);
  assert.equal(telegram.options.headers, undefined);
});
