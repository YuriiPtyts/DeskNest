import assert from "node:assert/strict";
import { test } from "node:test";
import { createPiHealthMonitor, createTelegramNotifier } from "../app/pi-health.js";

const healthy = () => ({ bootId: "boot-a", throttleFlags: 0, restarts: 0, journalCursor: "cursor-a", errors: 0,
  checks: { voltage: { active: false, message: "Undervoltage detected. Check the power supply and cable.", recovery: "Supply voltage returned to normal." },
    http: { active: false, message: "DeskNest HTTP is unavailable.", recovery: "DeskNest HTTP recovered.", threshold: 2 } } });

function fixture(overrides = {}) {
  let time = Date.parse("2026-12-14T10:00:00Z"), snapshot = healthy(), stored;
  const messages = [], writes = [];
  const monitor = createPiHealthMonitor({
    recipients: ["7", "11"], hostname: "raspberrypi",
    sample: async () => snapshot,
    notify: async (recipient, text) => { messages.push({ recipient, text }); },
    load: async () => stored,
    save: async (state) => { stored = structuredClone(state); writes.push(stored); },
    now: () => time,
    ...overrides,
  });
  return { monitor, messages, writes, get state() { return stored; },
    setSnapshot(value) { snapshot = value; }, advance(ms = 30000) { time += ms; } };
}

test("health alerts announce monitoring, voltage transitions and recovery to each allowed recipient once", async () => {
  const f = fixture();
  await f.monitor.check();
  assert.equal(f.messages.length, 2);
  assert.match(f.messages[0].text, /monitoring started/i);
  assert.deepEqual(f.messages.map(({ recipient }) => recipient), ["7", "11"]);
  const snapshot = healthy();
  snapshot.throttleFlags = 0x10001;
  snapshot.checks.voltage.active = true;
  f.setSnapshot(snapshot); f.advance();
  await f.monitor.check();
  assert.equal(f.messages.length, 4);
  assert.match(f.messages.at(-1).text, /Undervoltage/);
  f.advance(); await f.monitor.check();
  assert.equal(f.messages.length, 4);
  snapshot.throttleFlags = 0x10000;
  snapshot.checks.voltage.active = false;
  f.advance(); await f.monitor.check();
  assert.equal(f.messages.length, 6);
  assert.match(f.messages.at(-1).text, /returned to normal/);
  assert.ok(f.writes.length >= 6);
});

test("latched firmware flags catch brief voltage drops between checks and reset only with a new boot", async () => {
  const f = fixture();
  await f.monitor.check();
  const snapshot = healthy(); snapshot.throttleFlags = 0x50000;
  f.setSnapshot(snapshot); f.advance(); await f.monitor.check();
  assert.match(f.messages.at(-1).text, /recorded.*undervoltage/i);
  assert.match(f.messages.at(-1).text, /throttling/i);
  const count = f.messages.length;
  f.advance(); await f.monitor.check(); assert.equal(f.messages.length, count);
  snapshot.bootId = "boot-b";
  f.advance(); await f.monitor.check();
  assert.match(f.messages.at(-1).text, /restarted/i);
  assert.match(f.messages.at(-1).text, /undervoltage/i);
});

test("transient HTTP failures need two checks; unknown sensor values cannot falsely recover an incident", async () => {
  const f = fixture(); await f.monitor.check();
  const snapshot = healthy(); snapshot.checks.http.active = true;
  f.setSnapshot(snapshot); f.advance(); await f.monitor.check();
  assert.equal(f.messages.length, 2);
  f.advance(); await f.monitor.check(); assert.equal(f.messages.length, 4);
  snapshot.checks.http.active = null;
  f.advance(); await f.monitor.check(); assert.equal(f.messages.length, 4);
  snapshot.checks.http.active = false;
  f.advance(); await f.monitor.check(); assert.equal(f.messages.length, 4);
  f.advance(); await f.monitor.check(); assert.match(f.messages.at(-1).text, /recovered/i);
});

test("delivery persists before sending, retries only failed recipients and survives a worker restart", async () => {
  let persisted, fail = true;
  const deliveries = [];
  const shared = {
    load: async () => persisted,
    save: async (state) => { persisted = structuredClone(state); },
    notify: async (recipient, text) => {
      assert.ok(persisted.queue.some((event) => event.pending.includes(recipient)));
      if (recipient === "11" && fail) throw new Error("offline with a secret token");
      deliveries.push({ recipient, text });
    },
  };
  const first = fixture(shared); await first.monitor.check();
  assert.deepEqual(deliveries.map(({ recipient }) => recipient), ["7"]);
  assert.deepEqual(persisted.queue[0].pending, ["11"]);
  await first.monitor.check(); assert.equal(deliveries.length, 1);
  fail = false;
  const second = fixture(shared); second.advance(16 * 60 * 1000);
  await second.monitor.check();
  assert.deepEqual(deliveries.map(({ recipient }) => recipient), ["7", "11"]);
  assert.equal(persisted.queue.length, 0);
});

test("service restarts and journal errors are summarized without raw logs and with an error cooldown", async () => {
  const f = fixture(); await f.monitor.check();
  const snapshot = healthy(); snapshot.restarts = 1; snapshot.errors = 3;
  f.setSnapshot(snapshot); f.advance(); await f.monitor.check();
  assert.match(f.messages.at(-1).text, /automatically restarted/i);
  assert.match(f.messages.at(-1).text, /3.*errors/i);
  snapshot.errors = 2;
  f.advance(); await f.monitor.check();
  assert.equal(f.messages.length, 4);
  f.advance(10 * 60 * 1000); snapshot.errors = 0;
  await f.monitor.check();
  assert.match(f.messages.at(-1).text, /2.*errors/i);
});

test("recipient changes drop pending messages to removed users and invalid state is not overwritten", async () => {
  const f = fixture({ notify: async () => { throw new Error("offline"); } });
  await f.monitor.check();
  const sent = [];
  const replacement = fixture({ recipients: ["7"], load: async () => f.state,
    notify: async (recipient) => sent.push(recipient) });
  replacement.advance(16 * 60 * 1000); await replacement.monitor.check();
  assert.deepEqual(sent, ["7"]);
  let saved = false;
  const invalid = fixture({ load: async () => ({ version: 999 }), save: async () => { saved = true; } });
  await assert.rejects(invalid.monitor.check(), /state/i);
  assert.equal(saved, false);
});

test("Telegram sender uses private messages, rejects failed API responses and never exposes the token", async () => {
  const requests = [];
  const notify = createTelegramNotifier({ token: "synthetic-private-token", request: async (url, options) => {
    requests.push({ url, options });
    return Response.json({ ok: true });
  } });
  await notify("7", "Power warning");
  assert.deepEqual(JSON.parse(requests[0].options.body), { chat_id: "7", text: "Power warning" });
  assert.ok(requests[0].options.signal);
  const failed = createTelegramNotifier({ token: "synthetic-private-token", request: async () => {
    throw new Error("https://api.telegram.org/botsynthetic-private-token/sendMessage");
  } });
  await assert.rejects(failed("7", "Warning"), (error) => !error.message.includes("synthetic-private-token"));
  const limited = createTelegramNotifier({ token: "test", request: async () =>
    Response.json({ ok: false, parameters: { retry_after: 90 } }, { status: 429 }) });
  await assert.rejects(limited("7", "Warning"), (error) => error.retryAfterMs === 90000);
});

test("unchanged healthy checks do not repeatedly rewrite the SD card", async () => {
  const f = fixture();
  await f.monitor.check();
  const writes = f.writes.length;
  for (let index = 0; index < 10; index++) { f.advance(); await f.monitor.check(); }
  assert.equal(f.writes.length, writes);
});

test("an overlapping timer tick cannot duplicate delivery or race state writes", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let samples = 0;
  const f = fixture({ sample: async () => { samples++; await gate; return healthy(); } });
  const first = f.monitor.check(), second = f.monitor.check();
  release(); await Promise.all([first, second]);
  assert.equal(samples, 1);
  assert.equal(f.messages.length, 2);
});

test("offline queues stay bounded and describe the loss of older notifications", async () => {
  const f = fixture({ notify: async () => { throw new Error("offline"); } });
  const snapshot = healthy(); f.setSnapshot(snapshot);
  for (let index = 0; index < 120; index++) {
    snapshot.checks.voltage.active = index % 2 === 0;
    f.advance(); await f.monitor.check();
  }
  assert.equal(f.state.queue.length, 100);
  assert.ok(f.state.dropped > 0);
  assert.match(f.state.queue.at(-1).text, /offline queue limit/);
});
