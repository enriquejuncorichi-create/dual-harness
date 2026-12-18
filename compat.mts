import { browserPath } from "./login.mts";
import {
  realpathSync,
  existsSync,
  readFileSync,
  lstatSync,
  readdirSync,
  mkdirSync,
  writeFileSync,
  mkdtempSync,
  rmSync,
  renameSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join, isAbsolute } from "node:path";
import { homedir, tmpdir } from "node:os";

type Dict = Record<string, unknown>;
function record(v: unknown): Dict {
  if (!v || typeof v !== "object" || Array.isArray(v))
    throw Error("Expected object");
  return v as Dict;
}
function entries(v: unknown) {
  return Object.entries(record(v === undefined ? {} : v));
}
function only(v: Dict, keys: string[]) {
  return Object.keys(v).every((k) => keys.includes(k));
}
const nameOK = (s: string) =>
  /^[a-z0-9][a-z0-9_-]{0,62}$/i.test(s) &&
  !/^(constructor|prototype|con|prn|aux|nul|com\d|lpt\d)$/i.test(s);
function file(p: string) {
  const stat = lstatSync(p);
  if (!stat.isFile() || stat.size > 4 * 1024 * 1024)
    throw Error("Expected regular file");
  return readFileSync(p, "utf8").replace(/^\uFEFF/, "");
}
export function settings(p: string): Dict {
  return existsSync(p) ? record(JSON.parse(file(p))) : {};
}
const provider =
  /\b(claude|codex|gemini|openai|anthropic)\b(?![/\\])|ANTHROPIC_|OPENAI_|CLAUDE_CODE_|api[-_]?key|bearer\s|sk-[\w-]{12}/i;
function commandHooks(
  user: Dict,
  hooks: Record<string, Dict[]>,
  skipped: string[],
) {
  for (const [event, groups] of entries(user.hooks)) {
    try {
      if (
        ![
          "PreToolUse",
          "PostToolUse",
          "PostToolUseFailure",
          "SessionStart",
          "SessionEnd",
          "Stop",
          "SubagentStop",
          "UserPromptSubmit",
          "PreCompact",
          "Notification",
        ].includes(event) ||
        !Array.isArray(groups)
      )
        throw Error();
      const validated = groups.map((g) => {
        const group = record(g);
        if (
          !only(group, ["matcher", "hooks"]) ||
          (group.matcher !== undefined && typeof group.matcher !== "string") ||
          !Array.isArray(group.hooks)
        )
          throw Error();
        for (const value of group.hooks) {
          const h = record(value);
          if (
            !only(h, ["type", "command", "timeout", "statusMessage"]) ||
            h.type !== "command" ||
            typeof h.command !== "string" ||
            !h.command.trim() ||
            provider.test(h.command.replace(/\bCLAUDE\.md\b/g, "guide.md")) ||
            (h.timeout !== undefined &&
              (!Number.isSafeInteger(h.timeout) || Number(h.timeout) < 1)) ||
            (h.statusMessage !== undefined &&
              typeof h.statusMessage !== "string")
          )
            throw Error();
        }
        return group;
      });
      if (user.disableAllHooks !== true) hooks[event] = validated;
      else skipped.push("disabled hooks");
    } catch {
      skipped.push(
        "unsupported event or command in " +
          (nameOK(event) ? event : "unknown event"),
      );
    }
  }
}
export function discover(base = homedir()) {
  const root = join(base, ".claude"),
    user = settings(join(root, "settings.json"));
  const hooks: Record<string, Dict[]> = Object.create(null),
    mcpServers: Dict = Object.create(null),
    docs: Record<string, string> = Object.create(null);
  const skipped: string[] = [];
  commandHooks(user, hooks, skipped);
  for (const [name, value] of entries(
    settings(join(base, ".claude.json")).mcpServers,
  )) {
    const s = record(value);
    if (
      nameOK(name) &&
      only(s, ["type", "command", "args"]) &&
      [undefined, "stdio"].includes(s.type as string | undefined) &&
      typeof s.command === "string" &&
      isAbsolute(s.command) &&
      existsSync(s.command) &&
      (!("args" in s) ||
        (Array.isArray(s.args) &&
          s.args.every((x) => typeof x === "string"))) &&
      !provider.test(JSON.stringify(s))
    )
      mcpServers[name] = s;
    else
      skipped.push(
        "MCP requires unsupported transport, executable, environment or authentication",
      );
  }
  for (const kind of ["skills", "agents"]) {
    const dir = join(root, kind);
    if (!existsSync(dir)) continue;
    if (!lstatSync(dir).isDirectory()) throw Error("Linked directory");
    for (const item of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      try {
        const skill = kind === "skills";
        const name = skill ? item.name : item.name.replace(/\.md$/, "");
        if (
          !nameOK(name) ||
          item.isSymbolicLink() ||
          (skill
            ? !item.isDirectory() || readdirSync(join(dir, name)).length !== 1
            : !item.isFile() || item.name !== name + ".md")
        )
          throw Error();
        const path = skill
          ? kind + "/" + name + "/SKILL.md"
          : kind + "/" + name + ".md";
        const source = file(join(root, path)).replaceAll("\r\n", "\n");
        const match =
          /^---\nname: ([\w-]+)\ndescription: ([\w .,()'-]{1,400})\n---\n([\s\S]+)$/.exec(
            source,
          );
        if (
          !match ||
          match[1] !== name ||
          /!\s*[`[]|\$\{CLAUDE|<\?/.test(source) ||
          provider.test(source)
        )
          throw Error();
        docs[path] = skill
          ? source
          : source.replace(
              "\n---\n",
              "\nmodel: inherit\ntools: Read, Glob, Grep\n---\n",
            );
      } catch {
        skipped.push(
          "unsupported " +
            kind +
            " file, link, front matter or bundled content",
        );
      }
    }
  }
  const plugins = entries(user.enabledPlugins).filter(
    ([, v]) => v === true,
  ).length;
  const snapshot = { hooks, mcpServers, docs };
  const digest = createHash("sha256")
    .update(JSON.stringify(snapshot))
    .digest("hex");
  return { snapshot, digest, skipped, plugins };
}
type Report = ReturnType<typeof discover>;
function approval(base: string) {
  return join(base, ".dual-harness-oss", "compat.sha256");
}
export function decide(
  report: Pick<Report, "digest">,
  key: string,
  base = homedir(),
) {
  if (key !== "off" && key !== report.digest) throw Error("Review required");
  mkdirSync(join(base, ".dual-harness-oss"), { recursive: true, mode: 0o700 });
  const dest = approval(base),
    temp = dest + "." + randomUUID();
  writeFileSync(temp, key, { flag: "wx", mode: 0o600 });
  renameSync(temp, dest);
}
function state(base: string) {
  return existsSync(approval(base)) ? file(approval(base)) : "off";
}
export function prepare(base = homedir(), project?: Project, native = false) {
  if (
    project?.count &&
    settings(join(base, ".claude", "settings.json")).disableAllHooks === true
  ) {
    console.error(
      "Required project hooks conflict with disableAllHooks. Launch stopped.",
    );
    throw Error("Project hooks disabled");
  }
  const expected = native ? "off" : state(base);
  if (expected === "off" && !project) return;
  const report = expected === "off" ? undefined : discover(base);
  if (report && expected !== report.digest) {
    console.error(
      "Configuration changed. Review dual-doctor before launching.",
    );
    throw Error("Approval expired");
  }
  const { docs, hooks, mcpServers } = report?.snapshot ?? {
    docs: {},
    hooks: Object.create(null) as Record<string, Dict[]>,
    mcpServers: {},
  };
  for (const [event, groups] of Object.entries(project?.hooks ?? {}))
    hooks[event] = [...(hooks[event] ?? []), ...groups];
  const root = mkdtempSync(join(tmpdir(), "dual-config-"));
  const close = () => rmSync(root, { recursive: true, force: true });
  const save = (path: string, data: string) =>
    writeFileSync(join(root, path), data, { flag: "wx", mode: 0o600 });
  try {
    const args: string[] = [];
    if (Object.keys(docs).length) {
      mkdirSync(join(root, "plugin", ".claude-plugin"), { recursive: true });
      save(
        "plugin/.claude-plugin/plugin.json",
        JSON.stringify({ name: "dual-local", version: "1.0.0" }),
      );
      for (const [p, data] of Object.entries(docs)) {
        mkdirSync(join(root, "plugin", p, ".."), { recursive: true });
        save("plugin/" + p, data);
      }
      args.push("--plugin-dir", join(root, "plugin"));
    }
    if (Object.keys(mcpServers).length) {
      save("servers.json", JSON.stringify({ mcpServers }));
      args.push("--mcp-config", join(root, "servers.json"));
    }
    return {
      args,
      close,
      writeSettings: (defaults: Dict) => {
        const permissions = record(defaults.permissions ?? {});
        for (const k of ["ask", "deny"] as const) {
          const rules = project?.rules[k] ?? [];
          if (rules.length)
            permissions[k] = [
              ...new Set([...((permissions[k] as string[]) ?? []), ...rules]),
            ];
        }
        save(
          "settings.json",
          JSON.stringify({ ...defaults, permissions, hooks }),
        );
        return join(root, "settings.json");
      },
    };
  } catch (e) {
    close();
    throw e;
  }
}
type Project = ReturnType<typeof projectReport>;
export function projectReport(cwd = process.cwd(), base = homedir()) {
  const start = realpathSync(cwd),
    home = realpathSync(base);
  let root = start;
  while (
    root !== home &&
    !existsSync(join(root, ".git")) &&
    dirname(root) !== root
  )
    root = dirname(root);
  if (!existsSync(join(root, ".git"))) root = start;
  if (root === home) throw Error("Launch in a project directory");
  const folder = join(root, ".claude");
  if (existsSync(folder) && !lstatSync(folder).isDirectory())
    throw Error("Linked project settings");
  const path = join(folder, "settings.json");
  const source = settings(path);
  const hooks: Record<string, Dict[]> = Object.create(null);
  const skipped: string[] = [];
  commandHooks(source, hooks, skipped);
  const rules = { ask: [] as string[], deny: [] as string[] };
  const permissions = record(source.permissions ?? {});
  for (const k of ["ask", "deny"] as const) {
    const value = permissions[k] === undefined ? [] : permissions[k];
    if (
      !Array.isArray(value) ||
      value.some((v) => typeof v !== "string" || !v.trim())
    )
      throw Error("Invalid project permission rule");
    rules[k] = value;
  }
  const hash = (v: string) => createHash("sha256").update(v).digest("hex");
  const dest = join(
    home,
    ".dual-harness-oss",
    "projects",
    hash(root) + ".sha256",
  );
  const digest = hash(JSON.stringify({ root, hooks, rules }));
  const previous = existsSync(dest) ? file(dest) : undefined;
  const count = Object.values(hooks)
    .flat()
    .reduce((n, g) => n + (g.hooks as unknown[]).length, 0);
  return {
    root,
    path,
    hooks,
    rules,
    count,
    skipped,
    digest,
    dest,
    previous,
    required: !!(
      count ||
      skipped.length ||
      rules.ask.length ||
      rules.deny.length ||
      previous
    ),
  };
}
export function approveProject(p: Project, key: string) {
  if (p.digest !== key || p.skipped.length || !p.required)
    throw Error("Project review required");
  mkdirSync(dirname(p.dest), { recursive: true, mode: 0o700 });
  const temp = p.dest + "." + randomUUID();
  writeFileSync(temp, key, { flag: "wx", mode: 0o600 });
  renameSync(temp, p.dest);
}
function reviewProject(args: string[]) {
  const p = projectReport();
  if (args[0] === "--approve-project" && args.length === 2)
    approveProject(p, args[1]);
  else if (args.length !== 1 || args[0] !== "--project") throw Error("usage");
  console.log("Project file", JSON.stringify(p.path));
  console.log(
    "Command hooks",
    p.count,
    Object.keys(p.hooks).join(", "),
    "ask",
    p.rules.ask.length,
    "deny",
    p.rules.deny.length,
  );
  console.log(
    "Excludes local settings, plugins, environment, models and allow rules. Review commands and referenced code. Approval covers only the selected settings in this checkout.",
  );
  if (p.skipped.length) {
    console.error("Blocked", ...p.skipped);
    process.exitCode = 1;
  } else if (!p.required) console.log("No project guards detected.");
  else if (args[0] === "--approve-project" || p.previous === p.digest)
    console.log("Approved for both launch modes.");
  else console.log("dual-doctor --approve-project", p.digest);
}
export function approvedProject(cwd = process.cwd(), base = homedir()) {
  const p = projectReport(cwd, base);
  if (!p.required) return;
  if (p.skipped.length || p.previous !== p.digest) {
    console.error(
      "Project guard review required. Run dual-doctor --project in this checkout. No hooks executed.",
    );
    throw Error("Approval expired");
  }
  return p;
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    if (args[0] === "--project" || args[0] === "--approve-project") {
      reviewProject(args);
    } else if (args.length === 1 && args[0] === "--off") {
      decide({ digest: "" }, "off");
      console.log("Local imports off for new sessions.");
    } else {
      const r = discover(),
        { hooks, docs, mcpServers } = r.snapshot;
      if (args.length) {
        if (args.length !== 2 || args[0] !== "--approve") throw Error();
        decide(r, args[1]);
      }
      const current = state(homedir());
      console.log(
        "Browser helper",
        existsSync(browserPath())
          ? "found"
          : "missing, install xdg-open or wslview",
      );
      console.log(
        "GPT uses the local ChatGPT bridge. Claude requires first-party login. No live connection tested.",
      );
      console.log(
        "Remote Control requires native Claude. GPT Auto Mode review is unavailable.",
      );
      console.log(
        "Claude binary",
        existsSync(
          join(
            homedir(),
            ".local",
            "bin",
            process.platform === "win32" ? "claude.exe" : "claude",
          ),
        )
          ? "found"
          : "missing",
      );
      console.log(
        "Local imports",
        current === "off"
          ? "off"
          : current === r.digest
            ? "approved"
            : "changed, launch blocked",
      );
      console.log(
        "Compatible hook events",
        Object.keys(hooks).join(", ") || "none",
      );
      console.log("Local MCP", Object.keys(mcpServers).join(", ") || "none");
      console.log("Plugin files", Object.keys(docs).join(", ") || "none");
      console.log("Excluded enabled plugins", r.plugins);
      for (const reason of new Set(r.skipped))
        console.log(
          "Excluded",
          r.skipped.filter((x) => x === reason).length,
          reason,
        );
      console.log(
        "Use dual-doctor --project for repository guards. Plugin guards excluded. Review your local files and executable dependencies before enabling. Commands can access your account and network.",
      );
      console.log("dual-doctor --approve", r.digest);
    }
  } catch {
    console.error(
      "Review failed. Check local files and run dual-doctor again. No automatic approval.",
    );
    process.exitCode = 1;
  }
}
