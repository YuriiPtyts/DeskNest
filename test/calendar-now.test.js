import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";

const exec = promisify(execFile);

test("from-now creation anchors to the server clock while preserving deadlines and durations", async () => {
  const directory = await mkdtemp(join(tmpdir(), "desknest-calendar-now-"));
  const script = `
    import assert from "node:assert/strict";
    import { mock } from "node:test";
    let reply;
    let now = Date.parse("2026-12-01T21:01:23.368Z");
    Date.now = () => now;
    const inserts = [], requests = [];
    mock.module(${JSON.stringify(import.meta.resolve("googleapis/build/src/apis/calendar/index.js"))}, { namedExports: {
      auth: { OAuth2: class { setCredentials() {} } },
      calendar: () => ({
        freebusy: { query: async () => ({ data: { calendars: { primary: { busy: [] } } } }) },
        events: { insert: async (event) => { inserts.push(event); return { data: event.requestBody }; } },
      }),
    } });
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      assert.ok(new URL(request.url).pathname.endsWith("/interactions"));
      const body = await request.json();
      requests.push(body);
      return new Response(JSON.stringify({ id: "calendar-now-test", object: "interaction", status: "completed",
        model: body.model, created: "2026-12-01T21:01:23Z",
        steps: [{ type: "model_output", content: [{ type: "text", text: JSON.stringify(reply) }] }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const calendar = await import(${JSON.stringify(new URL("../app/calendar.js", import.meta.url).href)});
    const generated = (start, end, durationMinutes = null, startNow = true) => ({
      calendarId: "primary", timing: !startNow ? "scheduled" : durationMinutes === null ? "now_until" : "now_for",
      durationMinutes, question: "",
      requestBody: { summary: "Focus",
        start: { dateTime: start, timeZone: "Europe/Warsaw" },
        end: { dateTime: end, timeZone: "Europe/Warsaw" },
      },
    });

    // Recorded failure: UTC 21:01 was returned as 21:01+01:00, one hour early.
    reply = generated("2026-12-01T21:01:23+01:00", "2026-12-01T23:30:00+01:00");
    await calendar.addNewEvent("Create a focus event from now until 23:30 today");
    assert.equal(Date.parse(inserts.at(-1).requestBody.start.dateTime), now,
      "An explicit from-now start must not be inserted one hour in the past");
    assert.equal(inserts.at(-1).requestBody.end.dateTime, "2026-12-01T23:30:00+01:00");
    assert.deepEqual(Object.keys(inserts.at(-1)).sort(), ["calendarId", "requestBody"]);
    assert.ok(requests.at(-1).input.includes("22:01:23"));
    assert.ok(requests.at(-1).response_format.schema.required.includes("timing"));

    // Even if AI infers a duration from a deadline, the explicit deadline wins.
    reply.durationMinutes = 85;
    await calendar.addNewEvent("Create a focus event from now until 23:30 today");
    assert.equal(inserts.at(-1).requestBody.end.dateTime, "2026-12-01T23:30:00+01:00");

    reply = generated("2026-12-01T21:01:23+01:00", "2026-12-01T21:31:23+01:00", 30);
    await calendar.addNewEvent("Add studying starting now for 30 minutes");
    assert.equal(Date.parse(inserts.at(-1).requestBody.start.dateTime), now);
    assert.equal(Date.parse(inserts.at(-1).requestBody.end.dateTime), now + 30 * 60000);

    // Future-relative language must not be changed into an immediate start.
    reply = generated("2026-12-01T23:01:23+01:00", "2026-12-01T23:31:23+01:00", 30, false);
    await calendar.addNewEvent("Add a focus event one hour from now for 30 minutes");
    assert.equal(inserts.at(-1).requestBody.start.dateTime, reply.requestBody.start.dateTime);

    // A UTC/local date boundary and the DST fallback must retain elapsed duration.
    for (const reference of ["2026-12-01T23:50:00Z", "2026-10-25T00:50:00Z", "2026-07-01T12:00:00Z"]) {
      now = Date.parse(reference);
      // The model's deliberately stale timestamps must not replace the current instant.
      reply = generated("2026-12-01T21:01:23+01:00", "2026-12-01T21:31:23+01:00", 30);
      await calendar.addNewEvent("Create a focus event from now for 30 minutes");
      assert.equal(Date.parse(inserts.at(-1).requestBody.start.dateTime), now);
      assert.equal(Date.parse(inserts.at(-1).requestBody.end.dateTime), now + 30 * 60000);
    }

    for (const durationMinutes of [0, -30, "30"]) {
      reply = generated("2026-12-01T21:01:23+01:00", "2026-12-01T21:31:23+01:00", durationMinutes);
      const count = inserts.length;
      await assert.rejects(calendar.addNewEvent("Create a focus event from now"), { code: "INVALID_CALENDAR_JSON" });
      assert.equal(inserts.length, count);
    }
    for (const timing of ["now", true]) {
      reply = { ...generated("2026-12-01T21:01:23+01:00", "2026-12-01T21:31:23+01:00", 30), timing };
      await assert.rejects(calendar.addNewEvent("Create a focus event from now"), { code: "INVALID_CALENDAR_JSON" });
    }
    reply = { ...generated("2026-12-01T21:01:23+01:00", "2026-12-01T21:31:23+01:00"), timing: "now_for" };
    await assert.rejects(calendar.addNewEvent("Create a focus event from now"), { code: "INVALID_CALENDAR_JSON" });
  `;
  try {
    await exec(process.execPath, ["--experimental-test-module-mocks", "--input-type=module", "-e", script], {
      cwd: directory,
      env: { ...process.env, GEMINI_API_KEY: "test-key", TZ: "Europe/London", CALENDAR_TIME_ZONE: "Europe/Warsaw" },
      timeout: 15000,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
