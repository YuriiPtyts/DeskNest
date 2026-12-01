import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";

const execFileAsync = promisify(execFile);
const serverUrl = new URL("../app/server.js", import.meta.url).href;
const botUrl = new URL("../app/bot.js", import.meta.url).href;
const calendarUrl = new URL("../app/calendar.js", import.meta.url).href;
const expressUrl = import.meta.resolve("express");

test("SIGTERM closes HTTP even when the Telegram runner handles the signal", async () => {
  const directory = await mkdtemp(join(tmpdir(), "desknest-shutdown-"));
  const script = `
    import { once } from "node:events";
    import { mock } from "node:test";
    mock.module(${JSON.stringify(calendarUrl)}, { namedExports: { getCalendarData: async () => null } });
    mock.module(${JSON.stringify(botUrl)}, { namedExports: {
      runBot: async () => { process.on("SIGTERM", () => {}); },
      stopBot: () => { console.log("TEST_BOT_STOPPED"); },
    } });
    const { default: express } = await import(${JSON.stringify(expressUrl)});
    const originalListen = express.application.listen;
    let server;
    express.application.listen = function (port, host, callback) {
      server = originalListen.call(this, 0, "127.0.0.1", callback);
      return server;
    };
    await import(${JSON.stringify(serverUrl)});
    if (!server.listening) await once(server, "listening");
    process.kill(process.pid, "SIGTERM");
  `;
  try {
    const { stdout } = await execFileAsync(process.execPath, ["--experimental-test-module-mocks", "--input-type=module", "-e", script], {
      cwd: directory,
      env: { ...process.env, PORT: "0" },
      timeout: 3000,
      killSignal: "SIGKILL",
    });
    assert.ok(stdout.includes("TEST_BOT_STOPPED"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
