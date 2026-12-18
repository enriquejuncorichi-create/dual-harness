import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkTree, dispatch, herdrEnv, workerPrompt } from "./herdr.mts";
import { parseArgs, profile } from "./launch.mts";

const env = {
  HC_TERMINAL_ID: "t1",
  HC_TERMINAL_SOCKET: "socket",
  HC_SCOPE: "test",
  HC_SESSION: "bad\nvalue",
  OPENAI_API_KEY: "forbidden",
  ANTHROPIC_AUTH_TOKEN: "forbidden",
};
const cwd = realpathSync(process.cwd());
const brief = "Review 'a & b' and $(example).";
test("Herdr is opt-in for coordinators and never forwards provider credentials", () => {
  for (const mode of ["gpt", "claude"]) {
    assert(parseArgs([mode, "--herdr", "--continue"]).herdr);
    assert.throws(() => parseArgs([mode, "--herdr", "--worker", "task"]));
  }
  assert.throws(() => parseArgs(["verify", "--herdr"]));
  assert.throws(() => parseArgs(["gpt", "--resume", "--worker", "task"]));
  assert.equal(profile(undefined, undefined, env).HC_TERMINAL_ID, undefined);
  const forwarded = herdrEnv(env);
  assert.equal(forwarded.HC_TERMINAL_SOCKET, "socket");
  assert.equal(forwarded.HC_SCOPE, "test");
  assert.equal(forwarded.HC_SESSION, undefined);
  assert.equal(forwarded.OPENAI_API_KEY, undefined);
  assert.equal(forwarded.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(herdrEnv(env, true).DUAL_HERDR_ROOT, undefined);
  assert.throws(() => herdrEnv({}));
});
test("worker stays on its requested provider and the brief is one literal argument", () => {
  for (const target of ["claude", "gpt-example"]) {
    const calls: string[][] = [];
    const id = dispatch(
      [target, "demo", cwd, brief],
      env,
      (args) => {
        calls.push(args);
        if (args[0] === "run") return { address: "t2" };
        if (args[0] === "ls") return { terminals: [] };
        return args[2] === "t1"
          ? { address: "t1", state: "live" }
          : {
              address: "t2",
              state: "live",
              parent: "t1",
              name: "demo",
              cwd,
              labels: { "dual-worker": target },
            };
      },
      () => {},
    );
    assert.equal(id, "t2");
    const start = calls.find((c) => c[0] === "run")!;
    assert(start.includes("--no-notify"));
    const parsed = parseArgs(
      start.slice(start.indexOf("--worker") - (target === "claude" ? 1 : 2)),
    );
    assert.equal(parsed.model ?? parsed.mode, target);
    const info = JSON.parse(parsed.worker!);
    assert.equal(info.task, brief);
    assert.equal(info.parent, "t1");
    assert.equal(info.cwd, cwd);
    assert.throws(
      () =>
        workerPrompt(parsed.worker!, target, { HC_TERMINAL_ID: "t2" }, () => ({
          address: "t2",
          state: "live",
          parent: "t9",
          name: "demo",
          cwd,
          labels: { "dual-worker": target },
        })),
      /Unverified worker/,
    );
  }
});
test("reject nested delegation, busy worktrees, wrong targets and multiline assignments", () => {
  let launches = 0;
  const call = (a: string[]) => {
    if (a[0] === "run") launches++;
    if (a[0] === "ls")
      return { terminals: [{ address: "t9", state: "live", cwd }] };
    return { address: "t1", state: "live" };
  };
  const args = ["claude", "demo", cwd, brief];
  for (const bad of [
    ["astra", "name", cwd, brief],
    ["claude", "bad name", cwd, brief],
    ["claude", "demo", cwd, "bad\nbrief"],
  ])
    assert.throws(
      () => dispatch(bad, env, call, () => {}),
      /Invalid assignment|short task/,
    );
  assert.throws(
    () => dispatch(args, { ...env, DUAL_HARNESS_WORKER: "1" }, call, () => {}),
    /Invalid/,
  );
  assert.throws(() => dispatch(args, env, call, () => {}), /already using/);
  assert.equal(launches, 0);
});
test(
  "require a clean linked checkout in the same Git repository",
  { timeout: 30000 },
  () => {
    const base = mkdtempSync(join(tmpdir(), "dual git ")),
      root = join(base, "primary"),
      tree = join(base, "linked tree");
    mkdirSync(root);
    const git = (...args: string[]) =>
      execFileSync("git", args, { cwd: root, stdio: "pipe" });
    git("init", "-q", "-b", "coordinator");
    git(
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-qm",
      "fixture",
    );
    git("worktree", "add", "-q", "-b", "feature/test", tree);
    checkTree(tree, root);
    assert.throws(() => checkTree(root, tree), /Primary checkout/);
    assert.throws(() => checkTree(tree, tree), /Coordinator/);
    assert.throws(() => checkTree("relative", root));
    writeFileSync(join(tree, "changed.txt"), "uncommitted");
    assert.throws(() => checkTree(tree, root), /Dirty/);
  },
);
