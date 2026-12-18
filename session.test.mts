import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { sessionStore } from "./session.mts";
import { setTimeout as pause } from "node:timers/promises";
const registration = { client: "test-client", subject: "synthetic" };
const grant = {
  access_token: "fake-access-initial",
  refresh_token: "fake-refresh-initial",
  scope: "offline_access resource.invoke chatgpt.tokens.use.direct",
  expires_in: 3600,
  token_type: "Bearer",
};
function folder() {
  const dir = mkdtempSync(join(tmpdir(), "harness-auth-test-"));
  writeFileSync(join(dir, "registration.json"), JSON.stringify(registration));
  return dir;
}
function instance(dir: string, offset = 0) {
  return sessionStore(dir, {
    now: () => Date.now() + offset,
    async signIn() {
      writeFileSync(join(dir, "sign-in"), "once", { flag: "wx" });
      await pause(120);
      return { ...registration, grant };
    },
    async refresh(_, value) {
      assert.equal(value, grant.refresh_token);
      writeFileSync(join(dir, "rotation"), "once", { flag: "wx" });
      await pause(120);
      return {
        ...grant,
        refresh_token: "fake-rotated",
        access_token: "fake-new",
      };
    },
  });
}

if (process.argv[2] === "fixture") {
  const offset = Number(process.argv[4]);
  const access = await instance(process.argv[3], offset).open(true);
  assert.equal(await access(), offset ? "fake-new" : grant.access_token);
} else {
  const child = (dir: string, offset: number) =>
    new Promise<void>((resolve, reject) => {
      const worker = spawn(
        process.execPath,
        [import.meta.filename, "fixture", dir, String(offset)],
        { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] },
      );
      let errors = "";
      worker.stderr.on("data", (chunk) => {
        errors += chunk;
      });
      worker.once("error", reject);
      worker.once("close", (code) =>
        code === 0 ? resolve() : reject(Error(errors)),
      );
    });
  test(
    "concurrent launchers sign in once, protect tokens, rotate once and invalidate existing sessions on sign-out",
    { timeout: 180000 },
    async () => {
      const dir = folder();
      await assert.rejects(instance(dir).open(false));
      assert.equal(existsSync(join(dir, "sign-in")), false);
      await Promise.all([child(dir, 0), child(dir, 0), child(dir, 0)]);
      const before = instance(dir);
      const token = await before.open(false);
      assert.equal(await token(), grant.access_token);
      const cipher = readFileSync(
        join(
          dir,
          process.platform === "win32" ? "session.dpapi" : "session.gcm",
        ),
      );
      assert.equal(cipher.includes(grant.refresh_token), false);
      assert.equal(cipher.includes(grant.access_token), false);
      await Promise.all([
        child(dir, 3590000),
        child(dir, 3590000),
        child(dir, 3590000),
      ]);
      assert.equal(await token(), "fake-new");
      let calls = 0;
      await instance(dir).signOut(async (client, refresh) => {
        calls++;
        assert.equal(client, registration.client);
        assert.equal(refresh, "fake-rotated");
      });
      assert.equal(calls, 1);
      await assert.rejects(token());
    },
  );
  test(
    "uncertain renewal cannot replay an old rotating token",
    { timeout: 100000 },
    async () => {
      const dir = folder();
      await instance(dir).open();
      const failed = sessionStore(dir, {
        now: () => Date.now() + 3600000,
        async signIn() {
          throw Error("unexpected browser");
        },
        async refresh() {
          throw Error("connection lost");
        },
      });
      await assert.rejects(failed.open(false), /connection lost/);
      await assert.rejects(instance(dir).open(false));
    },
  );
  test(
    "reject a changed registration and a damaged encrypted session",
    { timeout: 100000 },
    async () => {
      const dir = folder();
      await instance(dir).open();
      writeFileSync(
        join(dir, "registration.json"),
        JSON.stringify({ ...registration, client: "different" }),
      );
      await assert.rejects(instance(dir).open(false), /Wrong ChatGPT account/);
      writeFileSync(
        join(
          dir,
          process.platform === "win32" ? "session.dpapi" : "session.gcm",
        ),
        "invalid",
      );
      await assert.rejects(instance(dir).open(false), /protection failed/);
    },
  );
}
