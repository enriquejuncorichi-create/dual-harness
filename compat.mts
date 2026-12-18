import { browserPath } from "./login.mts";
import {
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
import { join, isAbsolute } from "node:path";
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
export function discover(base = homedir()) {
  const root = join(base, ".claude"),
    user = settings(join(root, "settings.json"));
  const hooks: Record<string, Dict[]> = Object.create(null),
    mcpServers: Dict = Object.create(null),
    docs: Record<string, string> = Object.create(null);
  const skipped: string[] = [];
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
            provider.test(h.command) ||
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
export function prepare(base = homedir()) {
  const expected = state(base);
  if (expected === "off") return;
  const report = discover(base);
  if (expected !== report.digest) {
    console.error(
      "Configuration changed. Review dual-doctor before launching.",
    );
    throw Error("Approval expired");
  }
  const { docs, hooks, mcpServers } = report.snapshot;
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
        save("settings.json", JSON.stringify({ ...defaults, hooks }));
        return join(root, "settings.json");
      },
    };
  } catch (e) {
    close();
    throw e;
  }
}
if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    if (args.length === 1 && args[0] === "--off") {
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
        "Project settings and plugin guards excluded. Review your local files and executable dependencies before enabling. Commands can access your account and network.",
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
