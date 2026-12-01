import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import { createAudioMeter, isAudioAuthorized } from "../app/audio.js";

const exec = promisify(execFile);

test("audio levels are normalized and clear when capture is inactive or stale", () => {
  let now = 0;
  const meter = createAudioMeter({ now: () => now, ceilingDb: -6, responseExponent: 1, adaptive: false });
  assert.equal(meter.snapshot().available, false);
  assert.equal(meter.snapshot().level, 0);
  assert.equal(meter.snapshot().sampleAgeMs, null);
  meter.update({ rms: 0.1, peak: 0.5 });
  assert.equal(meter.snapshot().db, -20);
  assert.ok(Math.abs(meter.snapshot().level - 40 / 54) < 0.0001);
  assert.ok(meter.snapshot().peakLevel > meter.snapshot().level);
  assert.equal(meter.snapshot().sequence, 1);
  now = 2000;
  assert.equal(meter.snapshot().available, false);
  assert.equal(meter.snapshot().level, 0);
  meter.update({ rms: 1, peak: 1 });
  assert.equal(meter.snapshot().level, 1);
  meter.update({ rms: 0, peak: 0 });
  assert.equal(meter.snapshot().level, 0);
  assert.ok(Number.isFinite(meter.snapshot().db));
  meter.update({ rms: 0.5, peak: 0.8, sourceActive: false });
  assert.equal(meter.snapshot().available, false);
  assert.equal(meter.snapshot().level, 0);
});

test("fixed-scale mode lifts quiet audio while loud audio keeps headroom", () => {
  const meter = createAudioMeter({ adaptive: false });
  meter.update({ rms: 0.01, peak: 0.0316227766 });
  const quiet = meter.snapshot();
  assert.equal(quiet.db, -40);
  assert.ok(quiet.level > 0.48 && quiet.level < 0.5);
  assert.ok(quiet.peakLevel - quiet.level > 0.14);
  meter.update({ rms: 0.02, peak: 0.02 });
  assert.ok(meter.snapshot().level - quiet.level > 0.09);
  meter.update({ rms: 0.5011872336, peak: 0.7943282347 });
  assert.equal(meter.snapshot().db, -6);
  assert.ok(meter.snapshot().level > 0.9 && meter.snapshot().level < 1);
  assert.ok(meter.snapshot().peakLevel < 1);
  meter.update({ rms: 0, peak: 0 });
  assert.equal(meter.snapshot().level, 0);
});

test("adaptive levels amplify small changes at both quiet and loud volumes", () => {
  for (const baseline of [-40, -10]) {
    let now = 0;
    const meter = createAudioMeter({ now: () => now });
    const send = (db) => {
      now += 50;
      const rms = 10 ** (db / 20);
      meter.update({ rms, peak: Math.min(1, rms * 2) });
      return meter.snapshot();
    };
    const steady = send(baseline);
    assert.equal(steady.level, 0.5);
    const louder = send(baseline + 1);
    assert.ok(louder.level - steady.level > 0.07, JSON.stringify(louder));
    const quieter = send(baseline - 1);
    assert.ok(louder.level - quieter.level > 0.15);
    assert.ok(quieter.peakLevel >= quieter.level);
    assert.equal(quieter.db, baseline - 1);
    const rangeBeforeReads = quieter.rangeFloorDb;
    now += 200;
    for (let read = 0; read < 10; read++) assert.equal(meter.snapshot().rangeFloorDb, rangeBeforeReads);
  }
});

test("adaptive range follows sustained volume without chasing every beat or inventing motion", () => {
  let now = 0;
  const meter = createAudioMeter({ now: () => now });
  const send = (db) => {
    now += 50;
    const rms = 10 ** (db / 20);
    meter.update({ rms, peak: rms });
    return meter.snapshot().level;
  };
  for (let sample = 0; sample < 80; sample++) assert.equal(send(-40), 0.5);
  assert.ok(send(-36) > 0.8);
  assert.ok(send(-44) < 0.2);
  assert.equal(send(-15), 1);
  let settled;
  for (let sample = 0; sample < 120; sample++) settled = send(-15);
  assert.ok(settled > 0.45 && settled < 0.65, settled);
  meter.update({ rms: 0, peak: 0 });
  assert.equal(meter.snapshot().level, 0);
  assert.equal(send(-40), 0.5);
  now += 2000;
  assert.equal(meter.snapshot().available, false);
  assert.equal(meter.snapshot().level, 0);
  assert.equal(send(-10), 0.5);
  meter.update({ rms: 0.1, peak: 0.1, sourceActive: false });
  assert.equal(meter.snapshot().level, 0);
  assert.equal(send(-40), 0.5);
});

test("adaptive levels stay bounded at the noise floor and digital full scale", () => {
  for (const db of [-60, -59, -1, 0]) {
    const meter = createAudioMeter();
    const rms = 10 ** (db / 20);
    meter.update({ rms, peak: 1 });
    const result = meter.snapshot();
    assert.ok(result.level >= 0 && result.level <= 1);
    assert.ok(result.peakLevel >= result.level && result.peakLevel <= 1);
    assert.ok(result.rangeFloorDb >= result.floorDb);
    assert.ok(result.rangeCeilingDb <= result.ceilingDb);
  }
});

test("invalid audio samples and credentials are rejected", () => {
  const meter = createAudioMeter();
  for (const value of [null, [], {}, { rms: -1 }, { rms: 2 }, { rms: "0.5" },
    { rms: NaN }, { rms: 0.5, peak: 0.1 }, { rms: 0.1, sourceActive: "yes" }]) {
    assert.throws(() => meter.update(value), { status: 400 });
  }
  assert.equal(meter.snapshot().sequence, 0);
  assert.equal(isAudioAuthorized("Bearer secret", "secret"), true);
  assert.equal(isAudioAuthorized("Bearer wrong", "secret"), false);
  assert.equal(isAudioAuthorized(undefined, "secret"), false);
  assert.equal(isAudioAuthorized("Bearer secret", ""), false);
  assert.throws(() => createAudioMeter({ floorDb: 0, ceilingDb: -6 }));
  for (const responseExponent of [0, -1, NaN, Infinity]) {
    assert.throws(() => createAudioMeter({ responseExponent }));
  }
  for (const adaptiveRangeDb of [0, -1, NaN, Infinity]) {
    assert.throws(() => createAudioMeter({ adaptiveRangeDb }));
  }
  assert.throws(() => createAudioMeter({ adaptive: "true" }));
});

test("real audio HTTP endpoints accept authenticated levels and serve ESP8266 JSON", async () => {
  const directory = await mkdtemp(join(tmpdir(), "desknest-audio-http-"));
  const script = `
    import assert from "node:assert/strict";
    import { once } from "node:events";
    import { mock } from "node:test";
    mock.module(${JSON.stringify(new URL("../app/calendar.js", import.meta.url).href)}, { namedExports: { getCalendarData: async () => null } });
    mock.module(${JSON.stringify(new URL("../app/bot.js", import.meta.url).href)}, { namedExports: { runBot: async () => {}, stopBot: () => {} } });
    const { default: express } = await import(${JSON.stringify(import.meta.resolve("express"))});
    const original = express.application.listen;
    let server;
    express.application.listen = function (port, host, callback) {
      server = original.call(this, 0, "127.0.0.1", callback); return server;
    };
    try {
      await import(${JSON.stringify(new URL("../app/server.js", import.meta.url).href)});
      if (!server.listening) await once(server, "listening");
      const url = "http://127.0.0.1:" + server.address().port + "/audio-level";
      const initial = await fetch(url);
      assert.equal(initial.headers.get("cache-control"), "no-store");
      assert.equal((await initial.json()).available, false);
      const post = (body, token = "audio-test-token") => fetch(url, {
        method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + token }, body,
      });
      assert.equal((await post(JSON.stringify({rms:0.5}), "wrong")).status, 401);
      assert.equal((await post(JSON.stringify({rms:0.1,peak:0.5,sourceActive:true}))).status, 204);
      const result = await (await fetch(url)).json();
      assert.equal(result.available, true);
      assert.equal(result.db, -20);
      assert.ok(result.level > 0 && result.level < 1);
      assert.equal((await post("{")).status, 400);
      assert.equal((await post(JSON.stringify({rms:"bad"}))).status, 400);
      assert.equal((await post(JSON.stringify({rms:0.1,extra:"x".repeat(3000)}))).status, 413);
      assert.equal((await post(JSON.stringify({rms:0,peak:0,sourceActive:false}))).status, 204);
      assert.equal((await (await fetch(url)).json()).level, 0);
      delete process.env.AUDIO_INGEST_TOKEN;
      assert.equal((await post(JSON.stringify({rms:0.5}))).status, 503);
    } finally {
      express.application.listen = original;
      if(server) await new Promise(resolve => server.close(resolve));
    }
  `;
  try {
    await exec(process.execPath, ["--experimental-test-module-mocks", "--input-type=module", "-e", script], {
      cwd: directory,
      env: { ...process.env, PORT: "0", AUDIO_INGEST_TOKEN: "audio-test-token", AUDIO_FLOOR_DB: "-60", AUDIO_CEILING_DB: "-6" },
      timeout: 15000,
    });
  } finally { await rm(directory, { recursive: true, force: true }); }
});
