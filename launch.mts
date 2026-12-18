import { herdrEnv, plugin, workerPrompt } from "./herdr.mts";
import { spawnSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import {
  approvedProject,
  prepare,
  settings as loadSettings,
} from "./compat.mts";
import { allowance } from "./session.mts";
import {
  existsSync,
  rmSync,
  readFileSync,
  mkdirSync,
  mkdtempSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { bridge } from "./adapter.mts";
import { login, safeDiagnostic } from "./login.mts";
import { verifyRoute, liveCheck, type Probe } from "./verify.mts";

export function profile(
  dir: string | undefined,
  route?: { url: string; key: string },
  source = process.env,
) {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(source)) {
    if (
      /^(path|pathext|systemroot|windir|comspec|temp|tmp|userprofile|username|appdata|localappdata|programdata|programfiles(\(x86\))?|homedrive|homepath|home|user|shell|tmpdir|lc_all|lc_ctype|term|term_program|lang|colorterm|processor_architecture|number_of_processors)$/i.test(
        k,
      )
    )
      env[k] = v;
  }
  // Even the default path as an override moves ~/.claude.json into ~/.claude.
  if (dir) env.CLAUDE_CONFIG_DIR = dir;
  else if (route) throw Error("A gateway needs an isolated profile");
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  // Claude Code disables native ToolSearch if experimental betas are disabled.
  // Preserve an explicit restriction. The launcher itself no longer sets it.
  if (source.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS === "1") {
    env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS = "1";
  }
  env.ENABLE_TOOL_SEARCH = "true";
  if (route) {
    env.ANTHROPIC_BASE_URL = route.url;
    env.ANTHROPIC_AUTH_TOKEN = route.key;
    env.NO_PROXY = "127.0.0.1";
    env.HTTP_PROXY = route.url;
    env.HTTPS_PROXY = route.url;
  }
  return env;
}

export function preferences(s: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const key of [
    "language",
    "preferredNotifChannel",
    "editorMode",
    "showTurnDuration",
    "spinnerTipsEnabled",
    "terminalProgressBarEnabled",
    "theme",
    "tui",
    "idleCompaction",
    "alwaysThinkingEnabled",
  ]) {
    if (typeof s[key] === "boolean" || typeof s[key] === "string")
      out[key] = s[key];
  }
  const p = s.permissions;
  if (p && typeof p === "object") {
    const rules: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(p)) {
      if (!["deny", "ask"].includes(k)) continue;
      if (!Array.isArray(v) || v.some((x) => typeof x !== "string"))
        throw Error("invalid restrictions");
      rules[k] = v;
    }
    const mode = (p as Record<string, unknown>).defaultMode;
    out.permissions = {
      ...rules,
      ...(["default", "plan", "auto"].includes(String(mode))
        ? { defaultMode: mode }
        : {}),
    };
  }
  return out;
}

export function modelAgents(choices: string[]) {
  return Object.fromEntries(
    choices.map((model) => {
      const name = model.replaceAll(".", "-");
      return [
        name,
        {
          model,
          description:
            "Use only when explicitly requested for a read-only investigation with " +
            model +
            ".",
          tools: ["Read", "Glob", "Grep"],
          prompt:
            "Investigate the requested question. Report findings and supporting evidence. Do not delegate.",
        },
      ];
    }),
  );
}

function statusCommand(model: string) {
  const command = [
    process.execPath,
    join(import.meta.dirname, "status.mts"),
  ].map((path) => {
    const normal = path.replaceAll("\\", "/");
    if (/[\x60$"%!\r\n]/.test(normal)) throw Error("Unsafe status path");
    return '"' + normal + '"';
  });
  if (process.versions.bun) {
    const config = command[1].replace(/status\.mts"$/, 'bunfig.toml"');
    command.splice(1, 0, "--no-env-file", "--no-install", "--config=" + config);
  }
  return { type: "command", command: command.join(" ") + " " + model };
}
export function gptDisplay(
  model: string,
  choices: string[] = [model],
  windowSize?: number,
) {
  if (
    !choices.includes(model) ||
    choices.some((id) => !/^gpt-[\w.-]+$/.test(id))
  )
    throw Error("Invalid model");
  const env: NodeJS.ProcessEnv = {
    ...(windowSize
      ? { CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(windowSize) }
      : {}),
    ANTHROPIC_MODEL: model,
    ANTHROPIC_CUSTOM_MODEL_OPTION: model,
    ANTHROPIC_CUSTOM_MODEL_OPTION_NAME: model + " · ChatGPT plan",
    ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION:
      "ChatGPT plan via OAuth. Use /model to switch.",
    ANTHROPIC_DEFAULT_MODEL: model,
  };
  for (const alias of ["OPUS", "SONNET", "HAIKU", "FABLE"]) {
    env["ANTHROPIC_DEFAULT_" + alias + "_MODEL"] = model;
    env["ANTHROPIC_DEFAULT_" + alias + "_MODEL_NAME"] =
      model + " · ChatGPT plan";
  }
  return {
    env,
    settings: {
      model,
      availableModels: choices,
      modelPicker: {
        replaceBuiltInOptions: true,
        options: choices.map((id) => ({
          model: id,
          label: id + " · ChatGPT plan",
        })),
      },
      statusLine: statusCommand(model),
    },
  };
}

export function isClaude(status: Record<string, unknown>, dir: string) {
  return (
    status.loggedIn === true &&
    status.authMethod === "claude.ai" &&
    status.apiProvider === "firstParty" &&
    typeof status.configDirectory === "string" &&
    resolve(status.configDirectory).toLowerCase() ===
      resolve(dir).toLowerCase() &&
    typeof status.subscriptionType === "string" &&
    /^(pro|max)$/i.test(status.subscriptionType)
  );
}

let diagnosticStage = "Launcher profile";
export function savedModel(value: unknown) {
  // /model persists this hint. The explicit launch selection still has to be
  // present in the current account's catalogue before any live routing.
  return (
    typeof value === "string" && /^gpt-[a-z0-9][a-z0-9.-]{0,95}$/.test(value)
  );
}
export function savedEffort(value: unknown) {
  if (typeof value !== "object" || !value || Array.isArray(value)) return false;
  return Object.entries(value).every(
    ([id, prefs]) =>
      /^gpt-[\w.-]+$/.test(id) &&
      typeof prefs === "object" &&
      prefs !== null &&
      !Array.isArray(prefs) &&
      Object.entries(prefs).every(
        ([key, level]) =>
          key === "effortLevel" &&
          typeof level === "string" &&
          ["low", "medium", "high", "xhigh", "max"].includes(level),
      ),
  );
}

export function parseArgs(input: string[]) {
  const [mode, ...args] = input;
  if (!["claude", "gpt", "verify", "login", "live"].includes(mode))
    throw Error("usage");
  const history: string[] = [];
  const interactive = mode === "claude" || mode === "gpt";
  const herdr = interactive && args[0] === "--herdr";
  if (herdr) args.shift();
  const worker =
    interactive &&
    !herdr &&
    args.length === (mode === "claude" ? 2 : 3) &&
    args.at(-2) === "--worker"
      ? args.pop()
      : undefined;
  if (worker !== undefined) {
    args.pop();
    if (!worker.trim() || (mode === "gpt" && !savedModel(args[0])))
      throw Error("usage");
  }
  if (
    ["gpt", "claude"].includes(mode) &&
    ["--resume", "--continue"].includes(args[0])
  )
    history.push(args.shift()!);
  if (mode === "claude" && args[0] === "--remote-control")
    history.push(args.shift()!);
  const model = args.shift();
  if (
    args.length ||
    (model !== undefined &&
      (!["live", "gpt"].includes(mode) || !savedModel(model)))
  )
    throw Error("usage");
  return {
    mode,
    model,
    history,
    ...(herdr ? { herdr: true } : {}),
    ...(worker ? { worker } : {}),
  };
}
export function checkProfile(dir: string) {
  const read = (file: string) => {
    const path = join(dir, file);
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  };
  const state = read(".claude.json");
  const credentials = read(".credentials.json");
  if (
    !state ||
    state.oauthAccount ||
    state.primaryApiKey ||
    state.apiKeyHelper ||
    !credentials ||
    typeof credentials !== "object" ||
    Array.isArray(credentials) ||
    Object.keys(credentials).some(
      (k) =>
        ![
          "mcpOAuth",
          "mcpOAuthClientConfig",
          "mcpOAuthDiscoveryState",
        ].includes(k),
    )
  )
    throw Error("unexpected Claude login");
}
async function main() {
  const { mode, model, history, herdr, worker } = parseArgs(
    process.argv.slice(2),
  );
  const link = herdr || worker ? herdrEnv(process.env, !!worker) : {};
  if (worker) workerPrompt(worker, model ?? mode);
  const home = join(homedir(), ".dual-harness-oss");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const quota = allowance(join(home, "openai"));
  if (mode === "gpt" || mode === "live") {
    const state = quota.read();
    if (state.paused) {
      console.error(
        "GPT paused across sessions. Verify reset and credits off in ChatGPT Settings > Usage before restarting dual-gpt.",
      );
      if (worker || mode !== "gpt" || !process.stdin.isTTY)
        throw Error("Paused");
      const tty = createInterface({
        input: process.stdin,
        output: process.stdout,
      });
      try {
        if (
          (await tty.question(
            "Type RESET to confirm renewed included usage with credits disabled > ",
          )) !== "RESET"
        )
          throw Error("Paused");
        await quota.resume(state.id);
      } finally {
        tty.close();
      }
    }
  }
  const guard =
    mode === "gpt" || mode === "live"
      ? { paused: quota.bind(), pause: quota.pause }
      : undefined;
  const fromHome =
    (mode === "gpt" || mode === "claude") &&
    resolve(process.cwd()).toLowerCase() === resolve(homedir()).toLowerCase();
  const nativeClaude = mode === "claude" || mode === "login";
  const isolated = mode === "live" || mode === "verify";
  const dir = isolated
    ? mkdtempSync(join(tmpdir(), "dual-probe-"))
    : nativeClaude
      ? join(homedir(), ".claude")
      : join(home, "gpt");
  const exe = join(
    homedir(),
    ".local",
    "bin",
    process.platform === "win32" ? "claude.exe" : "claude",
  );
  if (!existsSync(exe)) {
    console.error("Cannot access native Claude Code at", exe);
    throw Error("missing");
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!nativeClaude) checkProfile(dir);
  if (mode === "gpt")
    console.warn(
      "GPT gateway: Auto Mode cannot use Anthropic’s server-side safety check. You may be asked to approve actions. No automatic permission bypass.",
    );
  const project =
    (mode === "gpt" || mode === "claude") && !fromHome
      ? approvedProject()
      : undefined;
  if (project)
    console.log(
      "Approved project settings detected",
      project.count,
      "command hooks. Local settings and project plugins excluded.",
    );
  const settings = join(dir, "settings.json");
  const allowed = [
    "theme",
    "preferredNotifChannel",
    "editorMode",
    "language",
    "showTurnDuration",
    "alwaysThinkingEnabled",
    "permissions",
    "tui",
    "idleCompaction",
    "skillOverrides",
  ];
  if (!nativeClaude && existsSync(settings)) {
    const parsed = loadSettings(settings);
    if (
      Object.keys(parsed).some((k) =>
        k === "model"
          ? !savedModel(parsed[k])
          : k === "modelSettings"
            ? !savedEffort(parsed[k])
            : k === "switchModelsOnFlag" ||
                k === "skipDangerousModePermissionPrompt"
              ? typeof parsed[k] !== "boolean"
              : !allowed.includes(k),
      )
    )
      throw Error("unexpected profile settings");
  }
  const shared = join(homedir(), ".claude", "settings.json");
  const mainSettings = loadSettings(shared);
  const defaults = preferences(mainSettings);
  if (
    nativeClaude &&
    (mainSettings.apiKeyHelper ||
      Object.keys(mainSettings.env ?? {}).some((key) =>
        /^(ANTHROPIC_|CLAUDE_CODE_USE_(BEDROCK|VERTEX|FOUNDRY)|CLAUDE_CODE_OAUTH_TOKEN|OPENAI_|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NODE_OPTIONS|NODE_EXTRA_CA_CERTS|CLAUDE_CONFIG_DIR)/i.test(
          key,
        ),
      ))
  ) {
    console.error(
      "Claude profile contains an authentication or provider override. Stopping.",
    );
    throw Error("Provider override");
  }
  const args = [
    "--setting-sources",
    "user",
    ...(nativeClaude ? [] : ["--strict-mcp-config"]),
    ...(history.length ? history : ["--session-id", randomUUID()]),
    "--settings",
    JSON.stringify(defaults),
  ];
  const configDir = nativeClaude ? undefined : dir;

  const env = profile(configDir);
  if (mode === "login") {
    const result = spawnSync(
      exe,
      ["--setting-sources", "user", "auth", "login", "--claudeai"],
      { env, stdio: "inherit", cwd: home },
    );
    if (result.status !== 0) throw Error("login");
    return;
  }
  if (mode === "claude") {
    const result = spawnSync(
      exe,
      ["--setting-sources", "user", "auth", "status"],
      { env, encoding: "utf8", cwd: home },
    );
    if (result.status !== 0 || !isClaude(JSON.parse(result.stdout), dir)) {
      console.error(
        "Expected your first-party Claude Pro or Max login. Check claude auth status.",
      );
      throw Error("subscription");
    }
  }
  let session: Awaited<ReturnType<typeof login>> | undefined;
  if (mode !== "claude") {
    const probeHome = isolated
      ? dir
      : mkdtempSync(join(tmpdir(), "dual-probe-"));
    try {
      const run: Probe = async (probe, prompt) => {
        const child = spawn(
          exe,
          [
            ...args.slice(0, 3),
            "--session-id",
            randomUUID(),
            "--settings",
            JSON.stringify(defaults),
            "--print",
            "--no-session-persistence",
            "--tools",
            "",
            "--output-format",
            "text",
            prompt,
          ],
          {
            env: profile(probeHome, probe),
            cwd: probeHome,
            windowsHide: true,
            stdio: ["ignore", "pipe", "ignore"],
            timeout: mode === "live" ? 120000 : 45000,
          },
        );
        let output = "";
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (part: string) => {
          output += part;
        });
        return new Promise<{ code: number | null; output: string }>(
          (resolveProbe, reject) => {
            child.once("error", reject);
            child.once("close", (code) => resolveProbe({ code, output }));
          },
        );
      };
      diagnosticStage = "Native Claude routing and refusal checks";
      await verifyRoute(run);
      console.log(
        "Local Claude Code routing and refusal checks passed. Billing and network isolation still require live verification.",
      );
      if (mode === "verify") return;
      diagnosticStage = "ChatGPT sign-in, protected storage or model selection";
      session = await login(join(home, "openai"), model, !worker);
      if (mode === "live") {
        diagnosticStage = "Live GPT inference and Claude response check";
        const evidence = await liveCheck(
          run,
          session.model,
          await session.token(),
          fetch,
          guard,
        );
        console.log("GPT round trip passed", evidence);
        console.log(
          "Check ChatGPT app usage for Dual Harness OSS. Billing and direct network connections remain unverified.",
        );
        return;
      }
    } finally {
      rmSync(probeHome, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  if (mode === "gpt" && !session) throw Error("No GPT login");
  diagnosticStage = "Claude Code session";
  const display = session
    ? gptDisplay(session.model, session.choices, session.windowSize)
    : undefined;
  if (display && session) {
    args[args.length - 1] = JSON.stringify({
      ...defaults,
      ...display.settings,
    });
    args.push(
      "--model",
      session.model,
      "--agents",
      JSON.stringify(modelAgents(session.choices)),
    );
  }
  const checked = project ? approvedProject() : undefined;
  if (checked?.digest !== project?.digest) throw Error("Approval expired");
  const local = prepare(homedir(), checked, nativeClaude);
  let route: Awaited<ReturnType<typeof bridge>> | undefined;
  try {
    if (local) {
      const idx = args.indexOf("--settings") + 1;
      args[idx] = local.writeSettings(JSON.parse(args[idx]));
      args.push(...local.args);
    }
    if (herdr) args.push("--plugin-dir", plugin);

    route = session
      ? await bridge(
          session.model,
          session.token,
          fetch,
          session.choices,
          guard,
        )
      : undefined;
    console.log(
      "Experimental session:",
      mode,
      session?.model ?? "",
      " | Live isolation unverified",
    );
    const interactiveEnv = {
      ...profile(configDir, route),
      ...display?.env,
      ...link,
    };
    if (mode === "claude" && history.includes("--remote-control")) {
      delete interactiveEnv.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC;
      interactiveEnv.DISABLE_TELEMETRY = "1";
    }
    const cwd = fromHome
      ? join(home, "workspace")
      : project?.count
        ? project.root
        : process.cwd();
    if (project?.count && cwd !== process.cwd())
      console.log(
        "Launching from the approved project root",
        JSON.stringify(cwd),
      );
    if (fromHome) {
      mkdirSync(cwd, { recursive: true, mode: 0o700 });
      console.log(
        "Using a separate workspace to avoid loading home-folder hooks:",
        cwd,
      );
    }
    if (worker) args.push(workerPrompt(worker, model ?? mode));
    const child = spawn(exe, args, {
      cwd,
      env: interactiveEnv,
      stdio: "inherit",
    });
    process.exitCode = await new Promise<number>((resolveExit, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => resolveExit(code ?? 1));
    });
  } finally {
    route?.close();
    local?.close();
  }
}
if (import.meta.main)
  main().catch((error: unknown) => {
    if (!(error instanceof Error && error.message === "usage")) {
      console.error(
        "Stopped. No fallback.",
        safeDiagnostic(diagnosticStage, error),
      );
    } else
      console.error(
        "Use bun launch.mts gpt [--herdr] [--resume | --continue] [gpt-model] or claude [--herdr] [--resume | --continue] [--remote-control], login, verify or live [gpt-model].",
      );
    process.exitCode = 1;
  });
