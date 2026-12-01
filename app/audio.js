import { timingSafeEqual } from "node:crypto";
import { performance } from "node:perf_hooks";

// Live meter data stays in memory; the Pi does not receive or store audio.
export function createAudioMeter({
  floorDb = -60,
  ceilingDb = 0,
  responseExponent = 0.65,
  staleAfterMs = 2000,
  now = () => performance.now(),
} = {}) {
  if (!Number.isFinite(floorDb) || !Number.isFinite(ceilingDb) || ceilingDb <= floorDb ||
      !Number.isFinite(responseExponent) || responseExponent <= 0 ||
      !Number.isFinite(staleAfterMs) || staleAfterMs <= 0) {
    throw new Error("Invalid audio meter range or stale timeout.");
  }
  let sample;
  let receivedAt;
  let sequence = 0;
  // Lift quiet signals without clipping loud audio before digital full scale.
  const normalize = (db) => Math.pow(Math.max(0, Math.min(1, (db - floorDb) / (ceilingDb - floorDb))), responseExponent);
  const decibels = (amplitude) => amplitude > 0 ? Math.max(floorDb, 20 * Math.log10(amplitude)) : floorDb;
  const rounded = (value) => Math.round(value * 10000) / 10000;

  function update(payload) {
    const rms = payload?.rms;
    const peak = payload?.peak ?? rms;
    const sourceActive = payload?.sourceActive ?? true;
    if (!payload || Array.isArray(payload) || typeof sourceActive !== "boolean" ||
        !Number.isFinite(rms) || !Number.isFinite(peak) || rms < 0 || rms > 1 ||
        peak < rms || peak > 1) {
      throw Object.assign(new Error("Expected rms/peak numbers between 0 and 1, with peak >= rms."), { status: 400 });
    }
    sample = { rms, peak, sourceActive };
    receivedAt = now();
    sequence++;
  }

  function snapshot() {
    const sampleAgeMs = receivedAt === undefined ? null : Math.max(0, Math.floor(now() - receivedAt));
    const available = Boolean(sample?.sourceActive && sampleAgeMs !== null && sampleAgeMs < staleAfterMs);
    const rms = available ? sample.rms : 0;
    const peak = available ? sample.peak : 0;
    const db = decibels(rms);
    return {
      available,
      level: rounded(normalize(db)),
      peakLevel: rounded(normalize(decibels(peak))),
      rms: rounded(rms),
      peak: rounded(peak),
      db: Math.round(db * 10) / 10,
      sampleAgeMs,
      sequence,
      floorDb,
      ceilingDb,
      responseExponent,
    };
  }
  return { update, snapshot };
}

const meter = createAudioMeter({
  floorDb: Number(process.env.AUDIO_FLOOR_DB ?? -60),
  ceilingDb: Number(process.env.AUDIO_CEILING_DB ?? 0),
  responseExponent: Number(process.env.AUDIO_RESPONSE_EXPONENT ?? 0.65),
});

export function recordAudioLevel(payload) {
  meter.update(payload);
}

export function getAudioLevel() {
  return meter.snapshot();
}

export function isAudioAuthorized(header, token = process.env.AUDIO_INGEST_TOKEN) {
  if (!token || typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  const actual = Buffer.from(header.slice(7));
  const expected = Buffer.from(token);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
