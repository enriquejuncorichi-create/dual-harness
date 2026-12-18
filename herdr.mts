import { spawnSync } from "node:child_process";
import { existsSync, statSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const terminal = /^t[a-z0-9]+$/;
const workerName = /^[a-z][a-z0-9_-]{0,31}$/;
const root = import.meta.dirname;
export const plugin = join(root, "herdr");
type Info = {
  terminals?: Info[];
  address?: string;
  name?: string;
  parent?: string;
  state?: string;
  cwd?: string;
  labels?: Record<string, string>;
};
type Call = (args: string[]) => Info;

function run(command: string, args: string[]) {
  const p = spawnSync(command, args, {
    encoding: "utf8",
    windowsHide: true,
    timeout: 20000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (p.status !== 0) throw Error("Command failed");
  return p.stdout.trim();
}
const hc: Call = (args) => JSON.parse(run("hc", args));
function identity(env: NodeJS.ProcessEnv) {
  const id = env.HC_TERMINAL_ID;
  if (!id || !terminal.test(id)) throw Error("Run inside Herdr");
  return id;
}
export function herdrEnv(source: NodeJS.ProcessEnv, worker = false) {
  const env: NodeJS.ProcessEnv = { HC_TERMINAL_ID: identity(source) };
  for (const k of [
    "HC_SCOPE",
    "HC_TERMINAL_SOCKET",
    "HC_SESSION",
    "HC_SOCKET",
  ]) {
    const v = source[k];
    if (v && !/[\0\r\n]/.test(v)) env[k] = v;
  }
  if (worker) env.DUAL_HARNESS_WORKER = "1";
  else env.DUAL_HERDR_ROOT = root;
  return env;
}
// Git and Herdr can spell the same Windows directory differently (8.3 paths).
function sameDirectory(a: string, b: string) {
  const first = statSync(a, { bigint: true }),
    second = statSync(b, { bigint: true });
  if (
    !first.isDirectory() ||
    !second.isDirectory() ||
    !first.ino ||
    !second.ino
  )
    throw Error("Cannot establish directory identity");
  return first.dev === second.dev && first.ino === second.ino;
}
export function checkTree(path: string, base = process.cwd()) {
  if (!isAbsolute(path)) throw Error("Absolute worktree required");
  const git = (cwd: string, ...args: string[]) =>
    run("git", ["-C", cwd, ...args]);
  const repo = (cwd: string) =>
    realpathSync(
      git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"),
    );
  const top = (cwd: string) =>
    realpathSync(git(cwd, "rev-parse", "--show-toplevel"));
  const branch = git(path, "branch", "--show-current");
  const common = repo(path);
  if (!sameDirectory(top(path), path)) throw Error("Expected worktree root");
  if (sameDirectory(path, top(base)))
    throw Error("Coordinator checkout refused");
  if (!sameDirectory(common, repo(base))) throw Error("Wrong repository");
  if (sameDirectory(git(path, "rev-parse", "--absolute-git-dir"), common))
    throw Error("Primary checkout refused");
  if (
    !branch ||
    /^(main|master|trunk)$/i.test(branch) ||
    branch === git(base, "branch", "--show-current")
  )
    throw Error("Expected independent worker branch");
  if (git(path, "status", "--porcelain")) throw Error("Dirty worker checkout");
}
function brief(text: string) {
  if (!text?.trim() || text.length > 3000 || /[\x00-\x1f\x7f]/.test(text))
    throw Error("Expected one short task");
  return text;
}
function unused(cwd: string, call: Call, self?: string) {
  const { terminals } = call(["ls", "--json"]);
  if (
    !Array.isArray(terminals) ||
    terminals.some(
      (t) =>
        t.address !== self &&
        t.state === "live" &&
        t.cwd &&
        isAbsolute(t.cwd) &&
        existsSync(t.cwd) &&
        sameDirectory(t.cwd, cwd),
    )
  )
    throw Error("Terminal already using this checkout");
}
export function workerPrompt(
  text: string,
  provider: string,
  env = process.env,
  call: Call = hc,
) {
  const id = identity(env);
  const { parent, base, cwd, name, task, target } = JSON.parse(text);
  if (
    !terminal.test(parent) ||
    target !== provider ||
    !workerName.test(name) ||
    !isAbsolute(cwd) ||
    !sameDirectory(cwd, process.cwd()) ||
    !isAbsolute(base)
  )
    throw Error("Unexpected worker assignment");
  const self = call(["get", "--json", id]);
  if (
    self.address !== id ||
    self.state !== "live" ||
    self.parent !== parent ||
    self.name !== name ||
    self.labels?.["dual-worker"] !== provider ||
    !self.cwd ||
    !sameDirectory(self.cwd, process.cwd())
  )
    throw Error("Unverified worker");
  checkTree(cwd, base);
  unused(cwd, call, id);
  return (
    "You are a Herdr worker. Do not delegate, push, merge or change permissions. Follow repository safeguards. Finish with changes, tests and blockers. Assignment: " +
    brief(task)
  );
}
export function dispatch(
  input: string[],
  env = process.env,
  call: Call = hc,
  check = checkTree,
) {
  const [target, name, path, task] = input;
  const parent = identity(env);
  if (
    input.length !== 4 ||
    env.DUAL_HARNESS_WORKER ||
    !workerName.test(name) ||
    !(target === "claude" || /^gpt-[a-z0-9][a-z0-9.-]{0,95}$/.test(target))
  )
    throw Error("Invalid assignment");
  brief(task);
  const coordinator = call(["get", "--json", parent]);
  if (
    coordinator.address !== parent ||
    coordinator.state !== "live" ||
    coordinator.labels?.["dual-worker"]
  )
    throw Error("Coordinator required");
  check(path);
  const cwd = realpathSync(path);
  unused(cwd, call);
  const started = call([
    "run",
    "--bg",
    "--no-notify",
    "--json",
    "--parent",
    parent,
    "--name",
    name,
    "--cwd",
    cwd,
    "--label",
    "dual-worker=" + target,
    "--",
    process.execPath,
    ...(process.versions.bun
      ? [
          "--no-env-file",
          "--no-install",
          "--config=" + join(root, "bunfig.toml"),
        ]
      : []),
    join(root, "launch.mts"),
    ...(target === "claude" ? ["claude"] : ["gpt", target]),
    "--worker",
    JSON.stringify({
      parent,
      base: realpathSync(process.cwd()),
      cwd,
      name,
      task,
      target,
    }),
  ]);
  if (!started.address || !terminal.test(started.address))
    throw Error("No terminal");
  const child = call(["get", "--json", started.address]);
  if (
    child.address !== started.address ||
    child.name !== name ||
    child.state !== "live" ||
    child.parent !== parent ||
    child.labels?.["dual-worker"] !== target ||
    !child.cwd ||
    !sameDirectory(child.cwd, cwd)
  )
    throw Error("Worker identity uncertain");
  return child.address;
}
if (import.meta.main) {
  try {
    const id = dispatch(process.argv.slice(2));
    console.log(
      "Herdr terminal",
      id,
      "started. Check its screen for delivery, trust or sign-in.",
    );
  } catch {
    console.error(
      "Dispatch unconfirmed. Check hc ls and hc get by name before retrying. Use a live coordinator, explicit target, unique name, clean linked worktree and single-line brief.",
    );
    process.exitCode = 1;
  }
}
