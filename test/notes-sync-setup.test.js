import { execFile } from "node:child_process";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";

const exec = promisify(execFile);

test("Syncthing setup validates folder paths before mutations and preserves existing settings on success", async () => {
  const directory = await mkdtemp(join(tmpdir(), "desknest-sync-setup-"));
  const folder = join(directory, "new-notes");
  try {
    const script = `
      import assert from "node:assert/strict";
      import { mock } from "node:test";
      import { promisify } from "node:util";
      import { access } from "node:fs/promises";
      const peerId = Array(8).fill("AAAAAAA").join("-");
      const config = {
        gui: { apiKey: "synthetic-key", address: "127.0.0.1:8384" },
        devices: [{ deviceID: peerId, name: "Keep peer name", addresses: ["dynamic"], compression: "always" }],
        folders: [{ id: "desknest-notes", path: ${JSON.stringify(join(directory, "existing-notes"))},
          devices: [{ deviceID: "other-device" }], marker: "keep-folder-setting" }],
      };
      const execFile = () => { throw new Error("Use the promisified execFile interface"); };
      execFile[promisify.custom] = async (command, args) => {
        assert.equal(command, "syncthing");
        assert.deepEqual(args, ["cli", "config", "dump-json"]);
        return { stdout: JSON.stringify(config), stderr: "" };
      };
      mock.module("node:child_process", { namedExports: { execFile } });
      const requests = [], errors = [];
      globalThis.fetch = async (url, options) => {
        requests.push({ url, ...options });
        return Response.json(url.endsWith("/rest/system/status") ? { myID: "local-test-id" }
          : url.includes("/rest/db/ignores") ? { ignore: ["custom-ignore"] } : {});
      };
      console.error = (...args) => errors.push(args.join(" "));
      process.argv = [process.execPath, "configure-notes-sync.mjs", "--folder", ${JSON.stringify(folder)}, "--peer-id", peerId];
      await import(${JSON.stringify(new URL("../scripts/configure-notes-sync.mjs", import.meta.url).href)});
      assert.equal(process.exitCode, 1);
      assert.ok(errors.some(message => message.includes("already points somewhere else")));
      assert.ok(errors.every(message => !message.includes("synthetic-key")));
      assert.deepEqual(requests.filter(request => request.method !== "GET"), []);
      await assert.rejects(access(${JSON.stringify(folder)}), { code: "ENOENT" });
      process.exitCode = 0;

      // The exact same path remains a valid reconfiguration, not a conflict.
      config.folders[0].path = ${JSON.stringify(folder)};
      await import(${JSON.stringify(new URL("../scripts/configure-notes-sync.mjs?success", import.meta.url).href)});
      assert.equal(process.exitCode, 0);
      const writes = requests.filter(request => request.method !== "GET");
      assert.equal(writes.length, 3);
      assert.deepEqual(JSON.parse(writes[0].body), config.devices[0]);
      const savedFolder = JSON.parse(writes[1].body);
      assert.equal(savedFolder.path, ${JSON.stringify(folder)});
      assert.equal(savedFolder.marker, "keep-folder-setting");
      assert.equal(savedFolder.type, "sendreceive");
      assert.deepEqual(savedFolder.devices.map(device => device.deviceID), ["other-device", "local-test-id", peerId]);
      assert.deepEqual(JSON.parse(writes[2].body).ignore, ["custom-ignore", ".obsidian", ".DS_Store"]);
    `;
    await exec(process.execPath, ["--experimental-test-module-mocks", "--input-type=module", "-e", script], {
      cwd: directory, timeout: 10000,
    });
    await access(folder);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
