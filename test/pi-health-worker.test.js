import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";

const exec = promisify(execFile);

test("standalone worker persists private state, queues failed messages and never starts a Telegram poller", async () => {
  const directory = await mkdtemp(join(tmpdir(), "desknest-health-worker-"));
  try {
    const script = `
      import assert from "node:assert/strict";
      import { readFile, readdir, stat } from "node:fs/promises";
      import { join } from "node:path";
      import { mock } from "node:test";
      Object.defineProperty(process, "platform", { value: "linux" });
      const statePath = join(process.env.STATE_DIRECTORY, "state.json");
      let active = false, offline = false, clock = Date.parse("2026-12-14T12:00:00Z");
      Date.now = () => clock;
      mock.module(${JSON.stringify(new URL("../app/pi-health-probes.js", import.meta.url).href)}, { namedExports: {
        collectPiHealth: async ({ serverUrl }) => {
          assert.equal(serverUrl, "http://192.168.1.20:3000/audio-level");
          return { bootId: "boot-a", throttleFlags: active ? 0x10001 : 0x10000, restarts: 0, errors: 0,
            checks: { voltage: { active, message: "Undervoltage detected.", recovery: "Voltage recovered." } } };
        },
      } });
      const requests = [];
      globalThis.fetch = async (url, options) => {
        assert.ok(url.endsWith("/sendMessage"));
        if (offline) throw new Error("private token URL: " + url);
        requests.push(JSON.parse(options.body));
        return Response.json({ ok: true });
      };
      const { runPiHealth } = await import(${JSON.stringify(new URL("../scripts/pi-health.mjs", import.meta.url).href)});
      await runPiHealth({ once: true });
      assert.deepEqual(requests.map(request => request.chat_id), ["7", "11"]);
      assert.equal((await stat(statePath)).mode & 0o777, 0o600);
      assert.equal((await stat(process.env.STATE_DIRECTORY)).mode & 0o777, 0o700);
      active = true; clock += 30000;
      await runPiHealth({ once: true });
      assert.equal(requests.length, 4);
      await runPiHealth({ once: true });
      assert.equal(requests.length, 4);
      offline = true; active = false; clock += 30000;
      await runPiHealth({ once: true });
      let persisted = JSON.parse(await readFile(statePath, "utf8"));
      assert.equal(persisted.queue.length, 1);
      assert.deepEqual(persisted.queue[0].pending, ["7", "11"]);
      assert.ok(!JSON.stringify(persisted).includes("private token"));
      offline = false; clock += 16 * 60 * 1000;
      await runPiHealth({ once: true });
      persisted = JSON.parse(await readFile(statePath, "utf8"));
      assert.equal(persisted.queue.length, 0);
      assert.equal(requests.length, 6);
      assert.match(requests.at(-1).text, /Voltage recovered/);
      assert.deepEqual(await readdir(process.env.STATE_DIRECTORY), ["state.json"]);
      // SIGTERM interrupts the loop's sleep, without touching the actual bot.
      const running = runPiHealth();
      setTimeout(() => process.emit("SIGTERM"), 20);
      await running;
    `;
    const result = await exec(process.execPath, ["--experimental-test-module-mocks", "--input-type=module", "-e", script], {
      cwd: directory, timeout: 5000,
      env: { ...process.env, TELEGRAM_BOT_TOKEN: "123456:synthetic-token", ALLOWED_TELEGRAM_USER_IDS: "7,11,invalid,7",
        HOST: "192.168.1.20", PORT: "3000", STATE_DIRECTORY: join(directory, "state"), PI_HEALTH_INTERVAL_SECONDS: "30" },
    });
    assert.ok(!result.stdout.includes("synthetic-token"));
    await assert.rejects(access(join(directory, "desknest.db")), { code: "ENOENT" });
    await assert.rejects(access(join(directory, "notes")), { code: "ENOENT" });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("Pi health installer creates an independent hardened systemd worker using only synthetic sudo", async () => {
  const directory = await mkdtemp(join(tmpdir(), "desknest-health-install-"));
  try {
    const bin = join(directory, "bin");
    await mkdir(bin);
    const scripts = {
      uname: "#!/bin/sh\necho Linux\n",
      id: "#!/bin/sh\necho desknest\n",
      node: "#!/bin/sh\nexit 99\n",
      flock: "#!/bin/sh\nexit 99\n",
      sudo: '#!/bin/sh\nprintf "%s\\n" "$*" >> "$FIXTURE_LOG"\nif [ "$1" = install ]; then /bin/cp "$4" "$FIXTURE_UNIT"; fi\n',
    };
    for (const [name, content] of Object.entries(scripts)) await writeFile(join(bin, name), content, { mode: 0o755 });
    await exec("bash", [new URL("../scripts/install-pi-health.sh", import.meta.url).pathname], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: directory,
        FIXTURE_LOG: join(directory, "commands.log"), FIXTURE_UNIT: join(directory, "unit.service") }, timeout: 5000,
    });
    const unit = await readFile(join(directory, "unit.service"), "utf8");
    assert.match(unit, /After=network-online.target desknest.service/);
    assert.ok(!unit.includes("Requires=desknest") && !unit.includes("BindsTo=desknest"));
    assert.match(unit, /flock" -n \/var\/lib\/desknest-health\/monitor.lock/);
    assert.match(unit, /StateDirectoryMode=0700/);
    assert.match(unit, /ProtectSystem=strict/);
    assert.match(unit, /NoNewPrivileges=true/);
    assert.match(unit, /SupplementaryGroups=video systemd-journal/);
    const commands = await readFile(join(directory, "commands.log"), "utf8");
    assert.match(commands, /systemctl enable desknest-health.service/);
    assert.match(commands, /systemctl restart desknest-health.service/);
    assert.ok(!commands.includes("restart desknest.service"));
    assert.ok((await readdir(directory)).every((name) => !name.startsWith("tmp.")));
  } finally { await rm(directory, { recursive: true, force: true }); }
});
