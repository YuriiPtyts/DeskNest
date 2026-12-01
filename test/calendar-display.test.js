import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";

const execFileAsync = promisify(execFile);
const calendarUrl = new URL("../app/calendar.js", import.meta.url).href;
const serverUrl = new URL("../app/server.js", import.meta.url).href;
const botUrl = new URL("../app/bot.js", import.meta.url).href;
const googleUrl = import.meta.resolve("googleapis/build/src/apis/calendar/index.js");
const expressUrl = import.meta.resolve("express");

test("calendar display refreshes deleted events, supports all-day data, and reports upstream failures", async () => {
  const directory = await mkdtemp(join(tmpdir(), "desknest-calendar-display-"));
  const script = `
    import assert from "node:assert/strict";
    import { once } from "node:events";
    import { mock } from "node:test";
    let responseData = { items: [] };
    let queryError;
    const errors = [];
    const originalError = console.error;
    console.error = (...args) => {
      if (args[0] === "Calendar request failed:") errors.push(args.join(" "));
      else originalError(...args);
    };
    mock.module(${JSON.stringify(googleUrl)}, { namedExports: {
      auth: { OAuth2: class { setCredentials() {} } },
      calendar: () => ({ events: { list: async () => {
        if (queryError) throw queryError;
        return { data: responseData };
      } } }),
    } });
    mock.module(${JSON.stringify(botUrl)}, { namedExports: { runBot: async () => {} } });
    const calendar = await import(${JSON.stringify(calendarUrl)});

    assert.equal(await calendar.getCalendarData(), null);
    responseData = {};
    assert.equal(await calendar.getCalendarData(), null);
    assert.equal(process.exitCode, undefined);
    assert.equal(errors.length, 0, errors.join("; "));

    const realNow = Date.now;
    try {
      responseData = { items: [{ summary: "Meeting",
        start: { dateTime: "2026-12-01T10:00:00+01:00" },
        end: { dateTime: "2026-12-01T11:00:00+01:00" },
      }] };
      Date.now = () => Date.parse("2026-12-01T10:00:00+01:00");
      const timed = await calendar.getCalendarData();
      assert.equal(timed.title, "Meeting");
      assert.equal(timed.timeLabel, "10:00 - 11:00");
      assert.equal(timed.current, true);
      assert.equal(timed.startsAt, Date.parse("2026-12-01T10:00:00+01:00"));
      assert.ok(Number.isFinite(timed.startsAt) && Number.isFinite(timed.endsAt));
      Date.now = () => Date.parse("2026-12-01T11:00:00+01:00");
      assert.equal((await calendar.getCalendarData()).current, false);

      responseData = { items: [{ summary: "Summer meeting",
        start: { dateTime: "2026-07-01T10:00:00+02:00" },
        end: { dateTime: "2026-07-01T11:00:00+02:00" },
      }] };
      assert.equal((await calendar.getCalendarData()).timeLabel, "10:00 - 11:00");

      responseData = { items: [{ start: { date: "2026-03-29" }, end: { date: "2026-03-30" } }] };
      Date.now = () => Date.parse("2026-03-29T12:00:00+02:00");
      const allDay = await calendar.getCalendarData();
      assert.equal(allDay.title, "Untitled event");
      assert.equal(allDay.timeLabel, "All day");
      assert.equal(allDay.current, true);
      assert.equal((allDay.endsAt - allDay.startsAt) / 3600000, 23);

      process.env.CALENDAR_TIME_ZONE = "America/New_York";
      const configured = await import(${JSON.stringify(calendarUrl + "?configured-timezone")});
      responseData = { items: [{ summary: "Configured timezone",
        start: { dateTime: "2026-12-01T10:00:00Z" },
        end: { dateTime: "2026-12-01T11:00:00Z" },
      }] };
      assert.equal((await configured.getCalendarData()).timeLabel, "05:00 - 06:00");
      responseData = { items: [{ start: { date: "2026-03-08" }, end: { date: "2026-03-09" } }] };
      const configuredAllDay = await configured.getCalendarData();
      assert.equal((configuredAllDay.endsAt - configuredAllDay.startsAt) / 3600000, 23);
      process.env.CALENDAR_TIME_ZONE = "Europe/Warsaw";
    } finally {
      Date.now = realNow;
    }

    // Exercise the actual Express route without starting Telegram or binding a LAN IP.
    responseData = { items: [{ summary: "Deleted meeting",
      start: { dateTime: "2026-12-01T10:00:00+01:00" },
      end: { dateTime: "2026-12-01T11:00:00+01:00" },
    }] };
    const { default: express } = await import(${JSON.stringify(expressUrl)});
    const originalListen = express.application.listen;
    let server;
    express.application.listen = function (port, host, callback) {
      assert.equal(host, "127.0.0.1");
      server = originalListen.call(this, 0, "127.0.0.1", callback);
      return server;
    };
    try {
      await import(${JSON.stringify(serverUrl)});
      if (!server.listening) await once(server, "listening");
      const url = "http://127.0.0.1:" + server.address().port + "/next";
      const first = await fetch(url);
      assert.equal((await first.json()).title, "Deleted meeting");

      // The next poll must not retain a deleted event from server startup.
      responseData = { items: [] };
      const response = await fetch(url);
      assert.equal(response.status, 200);
      assert.ok(response.headers.get("content-type").includes("application/json"));
      assert.equal(await response.text(), "null");
      assert.equal(response.headers.get("cache-control"), "no-store");

      responseData = { items: [{ summary: "Replacement event",
        start: { dateTime: "2026-12-01T12:00:00+01:00" },
        end: { dateTime: "2026-12-01T13:00:00+01:00" },
      }] };
      const replacement = await fetch(url);
      assert.equal((await replacement.json()).title, "Replacement event");
      assert.equal(errors.length, 0, errors.join("; "));

      queryError = new Error("Google request unavailable");
      const failed = await fetch(url);
      assert.equal(failed.status, 502);
      assert.deepEqual(await failed.json(), { error: "Could not fetch calendar data" });
      assert.equal(errors.length, 1);
      queryError = undefined;
      responseData = { items: [] };
      const recovered = await fetch(url);
      assert.equal(recovered.status, 200);
      assert.equal(await recovered.text(), "null");
      assert.equal(process.exitCode, undefined);
    } finally {
      express.application.listen = originalListen;
      if (server) await new Promise((resolve) => server.close(resolve));
    }
  `;
  try {
    await execFileAsync(process.execPath, ["--experimental-test-module-mocks", "--input-type=module", "-e", script], {
      cwd: directory,
      env: { ...process.env, GEMINI_API_KEY: "test-key", PORT: "0", HOST: "127.0.0.1", TZ: "Europe/London", CALENDAR_TIME_ZONE: "Europe/Warsaw" },
      timeout: 15000,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
