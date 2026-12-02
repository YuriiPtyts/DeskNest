import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { test } from "node:test";
import { createAudioMeter } from "../app/audio.js";

const exec = promisify(execFile);

test("embedded direct meter matches Pi adaptation, silence, invalid inputs, and rollover", async (t) => {
  const compiler = process.platform === "darwin" ? "clang++" : "g++";
  try { await exec(compiler, ["--version"]); }
  catch (error) { if (error.code === "ENOENT") return t.skip("A C++ compiler is needed for the embedded meter check"); throw error; }
  const directory = await mkdtemp(join(tmpdir(), "desknest-direct-meter-"));
  const trace = [
    [0, 0.01, 0.02, true], [20, 0.01122, 0.03, true], [40, 0.00891, 0.02, true],
    [60, 0, 0, true], [80, 0.3, 0.9, true], [100, 0.3, 0.9, false],
    [120, 0.01, 0.02, true], [1800, 0.5, 0.9, true],
    [4294967270, 0.01, 0.02, true], [4294967310, 0.01122, 0.02, true],
  ];
  let now = 0;
  const reference = createAudioMeter({ now: () => now, staleAfterMs: 1500 });
  const expected = trace.map(([timestamp, rms, peak, sourceActive]) => {
    now = timestamp;
    reference.update({ rms, peak, sourceActive });
    return reference.snapshot();
  });
  const header = fileURLToPath(new URL("../esp8266/audio_bar/direct_meter.h", import.meta.url));
  const source = `#include <cassert>
#include <iostream>
#include <iomanip>
#include <limits>
#include ${JSON.stringify(header)}
int main() {
  DirectAudioMeter meter;
  assert(!meter.available(0));
  std::cout << std::setprecision(9);
  ${trace.map(([timestamp, rms, peak, active]) => `
  assert(meter.update(${rms}, ${peak}, ${active}, static_cast<uint32_t>(${timestamp}ULL)));
  std::cout << meter.level(static_cast<uint32_t>(${timestamp}ULL)) << " "
    << meter.peakLevel(static_cast<uint32_t>(${timestamp}ULL)) << " "
    << meter.db(static_cast<uint32_t>(${timestamp}ULL)) << " "
    << meter.available(static_cast<uint32_t>(${timestamp}ULL)) << std::endl;`).join("")}
  assert(!meter.update(-1, 0, true, 100));
  assert(!meter.update(0.5, 0.1, true, 100));
  assert(!meter.update(std::numeric_limits<float>::quiet_NaN(), 1, true, 100));
  assert(!meter.available(static_cast<uint32_t>(4294967310ULL + 1500)));
  assert(meter.level(static_cast<uint32_t>(4294967310ULL + 1500)) == 0);
}`;
  try {
    const path = join(directory, "meter.cpp"), binary = join(directory, "meter");
    await writeFile(path, source);
    await exec(compiler, ["-std=c++11", "-Wall", "-Wextra", "-Werror", path, "-o", binary]);
    const { stdout } = await exec(binary);
    const rows = stdout.trim().split("\n").map((line) => line.split(" ").map(Number));
    assert.equal(rows.length, expected.length);
    for (const [index, [level, peak, db, available]] of rows.entries()) {
      assert.ok(Math.abs(level - expected[index].level) < 0.002, "RMS level at trace row " + index);
      assert.ok(Math.abs(peak - expected[index].peakLevel) < 0.002, "Peak level at trace row " + index);
      assert.ok(Math.abs(db - expected[index].db) < 0.06, "dB at trace row " + index);
      assert.equal(Boolean(available), expected[index].available);
    }
  } finally { await rm(directory, { recursive: true, force: true }); }
});
