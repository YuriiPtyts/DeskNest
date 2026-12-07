import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";

const exec = promisify(execFile);
const authorizeUrl = new URL("../app/authorize.mjs", import.meta.url).href;

test("authorization prints a consent link without loading unrelated Google clients", async () => {
  const directory = await mkdtemp(join(tmpdir(), "desknest-authorize-"));
  const script = `
    import assert from "node:assert/strict";
    import http from "node:http";
    // Exercise startup and real URL generation without reserving the user's port.
    http.Server.prototype.listen = function (port, host, ready) {
      assert.equal(port, 3000);
      assert.equal(host, "127.0.0.1");
      queueMicrotask(() => ready.call(this));
      return this;
    };
    await import(${JSON.stringify(authorizeUrl)});
  `;
  try {
    const { stdout } = await exec(process.execPath, ["--input-type=module", "-e", script], {
      cwd: directory,
      env: { ...process.env, GOOGLE_CLIENT_ID: "test-client", GOOGLE_CLIENT_SECRET: "test-secret" },
      timeout: 10000,
    });
    const link = stdout.split("\n").find((line) => line.startsWith("https://accounts.google.com/"));
    assert.ok(link, "Authorization must print a Google consent link");
    const url = new URL(link);
    assert.equal(url.searchParams.get("client_id"), "test-client");
    assert.equal(url.searchParams.get("redirect_uri"), "http://127.0.0.1:3000/callback");
    assert.equal(url.searchParams.get("access_type"), "offline");
    assert.equal(url.searchParams.get("prompt"), "consent");
    assert.ok(url.searchParams.get("state"));
    assert.ok(url.searchParams.get("scope").includes("calendar.events.freebusy"));
    assert.ok(!stdout.includes("test-secret"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("authorization explains an occupied callback port without leaking credentials", async () => {
  const directory = await mkdtemp(join(tmpdir(), "desknest-authorize-port-"));
  const script = `
    import http from "node:http";
    http.Server.prototype.listen = function () {
      queueMicrotask(() => this.emit("error", Object.assign(new Error("Address in use"), { code: "EADDRINUSE" })));
      return this;
    };
    await import(${JSON.stringify(authorizeUrl)});
  `;
  try {
    await assert.rejects(exec(process.execPath, ["--input-type=module", "-e", script], {
      cwd: directory,
      env: { ...process.env, GOOGLE_CLIENT_ID: "test-client", GOOGLE_CLIENT_SECRET: "test-secret" },
      timeout: 10000,
    }), (error) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /Port 3000 is already in use/);
      assert.match(error.stderr, /Stop the local DeskNest server/);
      assert.ok(!error.stderr.includes("test-secret"));
      return true;
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
