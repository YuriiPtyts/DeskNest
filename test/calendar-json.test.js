import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";

const execFileAsync = promisify(execFile);
const calendarUrl = new URL("../app/calendar.js", import.meta.url).href;
const googleUrl = import.meta.resolve("googleapis/build/src/apis/calendar/index.js");

test("calendar AI uses structured output and rejects prose or missing details cleanly", async () => {
  const directory = await mkdtemp(join(tmpdir(), "desknest-calendar-json-"));
  const script = `
    import assert from "node:assert/strict";
    import { mock } from "node:test";
    let reply = "To convert your description, please provide the event date.";
    const requests = [];
    const inserts = [], patches = [], queries = [];
    console.error = () => {};
    mock.module(${JSON.stringify(googleUrl)}, { namedExports: {
      auth: { OAuth2: class { setCredentials() {} } },
      calendar: () => ({
        freebusy: { query: async (params) => { queries.push(params); return { data: { calendars: { primary: { busy: [] } } } }; } },
        events: {
          insert: async (params) => { inserts.push(params); return { data: { id: "new-event", ...params.requestBody } }; },
          get: async () => ({ data: { id: "existing", ...event.requestBody } }),
          list: async () => ({ data: { items: [] } }),
          patch: async (params) => { patches.push(params); return { data: { id: "existing", ...event.requestBody, ...params.requestBody } }; },
        },
      }),
    } });
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      assert.ok(new URL(request.url).pathname.endsWith("/interactions"));
      const body = await request.json();
      requests.push(body);
      return new Response(JSON.stringify({ id: "calendar-json-test", object: "interaction", status: "completed",
        model: body.model, created: "2026-11-28T12:00:00Z",
        steps: reply === null ? [] : [{ type: "model_output", content: [{ type: "text", text: reply }] }],
      }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const calendar = await import(${JSON.stringify(calendarUrl)});
    await assert.rejects(calendar.addNewEvent("Meet a friend"), { code: "INVALID_CALENDAR_JSON" });
    assert.equal(inserts.length, 0);
    assert.equal(requests.at(-1).response_format.mime_type, "application/json");
    assert.equal(requests.at(-1).response_format.type, "text");
    assert.ok(requests.at(-1).response_format.schema.properties.requestBody);
    assert.ok(requests.at(-1).input.includes("Europe/Warsaw"));

    const event = { calendarId: "primary", requestBody: {
      summary: "Meeting", description: "Details", location: "Cafe",
      start: { dateTime: "2026-12-01T10:00:00+01:00", timeZone: "Europe/Warsaw" },
      end: { dateTime: "2026-12-01T11:00:00+01:00", timeZone: "Europe/Warsaw" },
    } };
    reply = JSON.stringify({ ...event, question: "" });
    assert.equal(await calendar.addNewEvent("Meeting December first at ten for an hour"), "Completed.");
    assert.deepEqual(inserts.at(-1), event);
    const fence = String.fromCharCode(96).repeat(3);
    reply = fence + "json\\n" + JSON.stringify(event) + "\\n" + fence;
    assert.equal(await calendar.addNewEvent("Meeting"), "Completed.");
    assert.deepEqual(inserts.at(-1), event);

    reply = JSON.stringify({ ...event, requestBody: { ...event.requestBody,
      start: { dateTime: "2026-12-01T23:00:00+01:00", timeZone: "Europe/Warsaw" },
      end: { dateTime: "2026-12-02T00:00:00+01:00", timeZone: "Europe/Warsaw" },
    } });
    assert.equal(await calendar.addNewEvent("Until midnight"), "Completed.");
    assert.equal(queries.at(-1).requestBody.timeMax, "2026-12-01T23:00:00.000Z");

    for (const invalid of [null, "", "null", "[]", "42", "{broken", JSON.stringify({ calendarId: "primary", requestBody: {} })]) {
      reply = invalid;
      const count = inserts.length;
      await assert.rejects(calendar.addNewEvent("Meeting"), { code: "INVALID_CALENDAR_JSON" });
      assert.equal(inserts.length, count);
    }
    reply = JSON.stringify({ calendarId: "primary", requestBody: null, question: "Which date and time should I use?" });
    await assert.rejects(calendar.addNewEvent("Meeting"), (error) =>
      error.code === "EVENT_DETAILS_REQUIRED" && error.message.includes("Which date and time"));

    reply = "To convert that edit, provide the new title.";
    await assert.rejects(calendar.changeCalendarEvent("existing", "summary", "Change it"), { code: "INVALID_CALENDAR_JSON" });
    assert.equal(patches.length, 0);
    assert.equal(requests.at(-1).response_format.mime_type, "application/json");
    assert.ok(requests.at(-1).response_format.schema.properties.summary);
    reply = JSON.stringify({ summary: "New title", question: "" });
    await calendar.changeCalendarEvent("existing", "summary", "Rename it");
    assert.deepEqual(patches.at(-1).requestBody, { summary: "New title" });
    reply = JSON.stringify({ summary: null, question: "What should the new title be?" });
    await assert.rejects(calendar.changeCalendarEvent("existing", "summary", "Rename it"), { code: "EVENT_DETAILS_REQUIRED" });

    reply = JSON.stringify({ start: event.requestBody.start, end: event.requestBody.end, question: "" });
    const changed = await calendar.changeCalendarEvent("existing", "time", "Move it to ten");
    assert.equal(changed.start.dateTime, event.requestBody.start.dateTime);
    assert.ok(requests.at(-1).response_format.schema.properties.start);

    // JS Date.parse normalizes impossible dates and 24:00 into another day.
    for (const [start, end] of [
      ["2026-02-29T10:00:00+01:00", "2026-02-29T11:00:00+01:00"],
      ["2026-04-31T10:00:00Z", "2026-04-31T11:00:00Z"],
      ["2026-12-01T24:00:00Z", "2026-12-02T01:00:00Z"],
      ["December 1, 2026 10:00:00Z", "December 1, 2026 11:00:00Z"],
      ["2026-12-01T10:00:00", "2026-12-01T11:00:00"],
      ["2026-12-01T10:00:00Z", "2026-12-01T24:00:00Z"],
    ]) {
      const body = { ...event.requestBody, start: { dateTime: start }, end: { dateTime: end } };
      reply = JSON.stringify({ ...event, requestBody: body });
      const saved = inserts.length, queried = queries.length, patched = patches.length;
      await assert.rejects(calendar.addNewEvent("Meeting"), { code: "INVALID_CALENDAR_JSON" });
      assert.equal(inserts.length, saved);
      assert.equal(queries.length, queried);
      reply = JSON.stringify({ start: body.start, end: body.end });
      await assert.rejects(calendar.changeCalendarEvent("existing", "time", "Move it"));
      assert.equal(patches.length, patched);
    }
    for (const [start, end] of [
      ["2028-02-29T23:15:00.123+01:00", "2028-03-01T00:15:00.123+01:00"],
      ["2026-12-01T23:30:00-05:30", "2026-12-02T00:30:00-05:30"],
      ["2026-12-01T10:00:00Z", "2026-12-01T11:00:00Z"],
    ]) {
      reply = JSON.stringify({ ...event, requestBody: { ...event.requestBody,
        start: { dateTime: start }, end: { dateTime: end } } });
      assert.equal(await calendar.addNewEvent("Meeting"), "Completed.");
      assert.equal(inserts.at(-1).requestBody.start.dateTime, start);
    }
  `;
  try {
    await execFileAsync(process.execPath, ["--experimental-test-module-mocks", "--input-type=module", "-e", script], {
      cwd: directory,
      env: { ...process.env, GEMINI_API_KEY: "test-key" },
      timeout: 15000,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
