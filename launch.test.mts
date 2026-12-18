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
