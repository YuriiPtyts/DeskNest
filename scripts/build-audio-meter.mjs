import { execFile } from "node:child_process";
import { cp, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

if (process.platform !== "darwin") throw new Error("Build the system-audio helper on macOS.");
const exec = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const source = join(root, "macos/audio-meter");
// Build outside Documents/iCloud, which can reattach signing-incompatible metadata.
const app = join(homedir(), "Library/Caches/DeskNestAudioMeter/DeskNest Audio Meter.app");
const binary = join(app, "Contents/MacOS/DeskNestAudioMeter");
await mkdir(dirname(binary), { recursive: true });
await cp(join(source, "Info.plist"), join(app, "Contents/Info.plist"));
await exec("swiftc", [
  "-O", "-swift-version", "5", "-parse-as-library", "-target", `${process.arch === "arm64" ? "arm64" : "x86_64"}-apple-macosx13.0`,
  "-framework", "AppKit", "-framework", "AVFoundation", "-framework", "ScreenCaptureKit",
  join(source, "AudioMeter.swift"), "-o", binary,
], { timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
await exec("xattr", ["-cr", app]);
await exec("codesign", ["--force", "--deep", "--sign", "-", "--identifier", "com.desknest.audio-meter", app]);
await exec("codesign", ["--verify", "--deep", "--strict", app]);

let destination = app;
if (process.argv.includes("--install")) {
  destination = join(homedir(), "Applications/DeskNest Audio Meter.app");
  await mkdir(dirname(destination), { recursive: true });
  await cp(app, destination, { recursive: true, force: true });
}
console.log(destination);
