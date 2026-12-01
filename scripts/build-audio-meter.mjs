import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

if (process.platform !== "darwin") throw new Error("Build the system-audio helper on macOS.");
const exec = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const source = join(root, "macos/audio-meter");
// Build outside Documents/iCloud, which can reattach signing-incompatible metadata.
const cache = join(homedir(), "Library/Caches/DeskNestAudioMeter");
await mkdir(cache, { recursive: true });
const build = await mkdtemp(join(cache, "build-"));
const app = join(build, "DeskNest Audio Meter.app");
const binary = join(app, "Contents/MacOS/DeskNestAudioMeter");
const installing = process.argv.includes("--install");
const destination = join(installing ? join(homedir(), "Applications") : cache, basename(app));
const identity = process.env.DESKNEST_CODESIGN_IDENTITY || "-";
let staging;
try {
  await mkdir(dirname(binary), { recursive: true });
  await cp(join(source, "Info.plist"), join(app, "Contents/Info.plist"));
  await exec("swiftc", [
    "-O", "-swift-version", "5", "-parse-as-library", "-target", `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macosx13.0`,
    "-framework", "AppKit", "-framework", "AVFoundation", "-framework", "ScreenCaptureKit",
    join(source, "AudioMeter.swift"), "-o", binary,
  ], { timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
  await exec("xattr", ["-cr", app]);
  await exec("codesign", ["--force", "--deep", "--sign", identity, "--identifier", "com.desknest.audio-meter", app]);
  await exec("codesign", ["--verify", "--deep", "--strict", app]);

  await mkdir(dirname(destination), { recursive: true });
  staging = await mkdtemp(join(dirname(destination), ".desknest-install-"));
  const replacement = join(staging, basename(app));
  const previous = join(staging, "previous.app");
  await cp(app, replacement, { recursive: true });
  await exec("codesign", ["--verify", "--deep", "--strict", replacement]);

  if (installing) {
    // TCC must not see an old running executable while its bundle is replaced.
    const installedBinary = join(destination, "Contents/MacOS/DeskNestAudioMeter");
    const pattern = "^" + installedBinary.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$";
    await exec("pkill", ["-TERM", "-f", pattern]).catch((error) => {
      if (error.code !== 1) throw error;
    });
    let running = true;
    for (let attempt = 0; attempt < 50; attempt++) {
      const result = await exec("pgrep", ["-f", pattern]).catch((error) => {
        if (error.code !== 1) throw error;
        return { stdout: "" };
      });
      running = Boolean(result.stdout.trim());
      if (!running) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (running) throw new Error("Quit DeskNest Audio Meter before installing the update.");
  }

  // Replace the bundle with fresh files instead of rewriting its signed executable in place.
  const hadPrevious = await rename(destination, previous).then(() => true).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return false;
  });
  try {
    await rename(replacement, destination);
  } catch (error) {
    if (hadPrevious) {
      await rename(previous, destination).catch((restoreError) => {
        staging = undefined;
        throw new Error(`The previous app is retained at ${previous}`, { cause: restoreError });
      });
    }
    throw error;
  }
} finally {
  await rm(build, { recursive: true, force: true });
  if (staging) await rm(staging, { recursive: true, force: true });
}
console.log(destination);
