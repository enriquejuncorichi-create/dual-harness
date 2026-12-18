import { test } from "node:test";
import assert from "node:assert/strict";
import { parseArgs } from "./launch.mts";
test("restrict models to GPT mode and reject extra options", () => {
  for (const args of [
    ["gpt", "--allow-all"],
    ["claude", "gpt-example"],
    ["gpt", "--resume", "--continue"],
    ["verify", "live"],
    ["login", "--help"],
    ["other"],
  ])
    assert.throws(() => parseArgs(args));
  assert.deepEqual(parseArgs(["gpt", "--continue", "gpt-example"]), {
    mode: "gpt",
    history: ["--continue"],
    model: "gpt-example",
  });
  assert.equal(parseArgs(["gpt"]).model, undefined);
  assert.deepEqual(parseArgs(["claude", "--resume"]).history, ["--resume"]);
});
import { checkProfile } from "./launch.mts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
test("GPT profile rejects native credentials before launch", () => {
  const folder = mkdtempSync(join(tmpdir(), "dh-profile-"));
  checkProfile(folder);
  writeFileSync(
    join(folder, ".credentials.json"),
    JSON.stringify({ claudeAiOauth: {} }),
  );
  assert.throws(() => checkProfile(folder));
  writeFileSync(join(folder, ".credentials.json"), "{}");
  writeFileSync(
    join(folder, ".claude.json"),
    JSON.stringify({ primaryApiKey: "placeholder" }),
  );
  assert.throws(() => checkProfile(folder));
});
import { spawnSync } from "node:child_process";
import { mkdirSync, copyFileSync } from "node:fs";
if (process.platform === "win32")
  for (const mode of ["gpt", "claude"]) {
    test(
      "Windows shortcut selects Bun first and preserves " + mode + " arguments",
      () => {
        const root = mkdtempSync(join(tmpdir(), "dual path "));
        const cwd = join(root, "project");
        mkdirSync(cwd);
        mkdirSync(join(root, "bin"));
        const file = "dual-" + mode + ".cmd";
        copyFileSync(
          join(import.meta.dirname, "bin", file),
          join(root, "bin", file),
        );
        copyFileSync(
          join(import.meta.dirname, "bunfig.toml"),
          join(root, "bunfig.toml"),
        );
        writeFileSync(join(cwd, ".env"), "DUAL_TEST_CANARY=unexpected");
        writeFileSync(
          join(cwd, "bunfig.toml"),
          'preload = ["./missing-preload.ts"]',
        );
        writeFileSync(
          join(root, "launch.mts"),
          'console.log([process.versions.bun?"bun":"node", ...process.argv.slice(2),process.env.DUAL_TEST_CANARY??"clean"].join(" "));process.exitCode=7',
        );
        const env = Object.fromEntries(
          Object.entries(process.env).filter(
            ([key]) => key.toLowerCase() !== "path",
          ),
        );
        for (const name of ["bun", "node"]) {
          if (
            spawnSync(name, ["--version"], { windowsHide: true }).status !== 0
          )
            continue;
          const probe = spawnSync(
            name,
            ["-e", "console.log(process.execPath)"],
            {
              encoding: "utf8",
              windowsHide: true,
            },
          );
          const path = join(probe.stdout.trim(), "..");
          const result = spawnSync(
            process.env.ComSpec!,
            ["/d", "/c", "..\\bin\\" + file + " --resume"],
            {
              cwd,
              env: { ...env, Path: name === "bun" ? process.env.PATH : path },
              encoding: "utf8",
              windowsHide: true,
            },
          );
          assert.equal(
            result.stdout.trim(),
            name + " " + mode + " --resume clean",
            result.stderr,
          );
          assert.equal(result.status, 7);
        }
      },
    );
  }
