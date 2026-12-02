import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import dotenv from "dotenv";

const exec = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const args = new Map();
for (let i = 2; i < process.argv.length; i++) {
  const key = process.argv[i];
  args.set(key, key === "--launch" || key === "--login" ? true : process.argv[++i]);
}
if (!args.get("--server")) throw new Error("Usage: node scripts/setup-audio-meter.mjs --server http://PI_IP:3000 [--pi user@host --identity KEY --pi-project PATH] [--launch] [--login]");
const serverURL = new URL("/audio-level", args.get("--server"));
if (!["http:", "https:"].includes(serverURL.protocol)) throw new Error("Use an HTTP(S) server URL.");

const envPath = join(root, ".env");
const original = await readFile(envPath, "utf8").catch((error) => { if (error.code === "ENOENT") return ""; throw error; });
const settings = dotenv.parse(original);
const hasToken = settings.AUDIO_INGEST_TOKEN && !settings.AUDIO_INGEST_TOKEN.startsWith("YOUR_");
const token = hasToken ? settings.AUDIO_INGEST_TOKEN : randomBytes(32).toString("hex");
if (!hasToken) {
  const line = `AUDIO_INGEST_TOKEN=${token}`;
  const updated = /^AUDIO_INGEST_TOKEN=.*$/m.test(original)
    ? original.replace(/^AUDIO_INGEST_TOKEN=.*$/m, line)
    : original.trimEnd() + `\n${line}\n`;
  await writeFile(envPath, updated, { mode: 0o600 });
}
const configPath = join(homedir(), "Library/Application Support/DeskNest/audio-meter.json");
await mkdir(dirname(configPath), { recursive: true });
await writeFile(configPath, JSON.stringify({ serverURL: serverURL.href, token, reportIntervalMs: 20 }, null, 2) + "\n", { mode: 0o600 });

const ledSecretsPath = join(root, "esp8266/audio_bar/secrets.h");
try {
  await readFile(ledSecretsPath);
} catch (error) {
  if (error.code !== "ENOENT") throw error;
  const displaySecrets = await readFile(join(root, "esp32/calendar_display/secrets.h"), "utf8").catch(() => "");
  const literal = (key, fallback) => new RegExp(key + '\\s*=\\s*("(?:\\\\.|[^"\\\\])*")').exec(displaySecrets)?.[1] ?? JSON.stringify(fallback);
  await writeFile(ledSecretsPath, `#pragma once\n\nconst char* WIFI_SSID = ${literal("WIFI_SSID", "YOUR_WIFI_NAME")};\nconst char* WIFI_PASSWORD = ${literal("WIFI_PASSWORD", "YOUR_WIFI_PASSWORD")};\nconst char* AUDIO_SERVER_URL = ${JSON.stringify(serverURL.href)};\n`, { mode: 0o600 });
}

// Transfer only the audio token, over SSH stdin. Other Pi credentials stay local.
if (args.get("--pi")) {
  const project = args.get("--pi-project") || "/home/desknest/server/DeskNest";
  const program = `const fs=require("node:fs"); let input=""; process.stdin.on("data", chunk=>input+=chunk); process.stdin.on("end",()=>{ const {path,token}=JSON.parse(input); let text=fs.existsSync(path)?fs.readFileSync(path,"utf8"):""; const line="AUDIO_INGEST_TOKEN="+token; text=/^AUDIO_INGEST_TOKEN=.*$/m.test(text)?text.replace(/^AUDIO_INGEST_TOKEN=.*$/m,line):text.trimEnd()+"\\n"+line+"\\n"; fs.writeFileSync(path,text,{mode:0o600}); });`;
  const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
  const sshArgs = [...(args.get("--identity") ? ["-i", args.get("--identity")] : []), "-o", "BatchMode=yes",
    args.get("--pi"), "node -e " + quote(program)];
  await new Promise((resolve, reject) => {
    const child = spawn("ssh", sshArgs, { stdio: ["pipe", "inherit", "inherit"] });
    child.on("error", reject);
    child.on("exit", (code) => code === 0 ? resolve() : reject(new Error("Could not configure the Pi audio token.")));
    child.stdin.end(JSON.stringify({ path: join(project, ".env"), token }));
  });
}

const { stdout } = await exec(process.execPath, [join(root, "scripts/build-audio-meter.mjs"), "--install"], { timeout: 150000 });
const app = stdout.trim();
if (args.get("--login")) {
  const escape = (value) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const launchAgent = join(homedir(), "Library/LaunchAgents/com.desknest.audio-meter.plist");
  await mkdir(dirname(launchAgent), { recursive: true });
  await writeFile(launchAgent, `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict>
<key>Label</key><string>com.desknest.audio-meter</string>
<key>ProgramArguments</key><array><string>${escape(join(app, "Contents/MacOS/DeskNestAudioMeter"))}</string></array>
<key>RunAtLoad</key><true/>
</dict></plist>\n`);
}
if (args.get("--launch")) await exec("open", [app]);
console.log("Audio helper:", app);
console.log("Server endpoint:", serverURL.href);
console.log("Configuration:", configPath);
console.log("The audio token was saved privately, not printed.");
