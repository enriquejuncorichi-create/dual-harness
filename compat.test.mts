import { projectReport, approveProject, approvedProject } from "./compat.mts";
import { plugin } from "./herdr.mts";
import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discover, prepare, decide } from "./compat.mts";
import { parseArgs, profile } from "./launch.mts";
import { bridge, completed, translate } from "./adapter.mts";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { verifyRoute } from "./verify.mts";
function fixture() {
  const base = mkdtempSync(join(tmpdir(), "dual-fixture-"));
  function put(path: string, data: string) {
    const filename = join(base, path);
    mkdirSync(join(filename, ".."), { recursive: true });
    writeFileSync(filename, data);
  }
  put(
    ".claude/settings.json",
    JSON.stringify({
      env: { OPENAI_API_KEY: "forbidden" },
      enabledPlugins: { "sample@test": true },
      hooks: {
        Stop: [{ hooks: [{ type: "prompt", prompt: "forbidden" }] }],
        SessionStart: [
          {
            hooks: [
              { type: "command", command: "echo fixture-ready > hook.log" },
            ],
          },
        ],
      },
    }),
  );
  put(
    ".claude/skills/demo/SKILL.md",
    "---\nname: demo\ndescription: Read the demo\n---\nCheck the demo.",
  );
  put(
    ".claude/agents/audit.md",
    "---\nname: audit\ndescription: Audit the demo\n---\nRead files.",
  );
  put(
    ".claude/agents/override.md",
    "---\nname: override\ndescription: Bad\nmodel: opus\n---\nOverride",
  );
  put(
    ".claude.json",
    JSON.stringify({
      mcpServers: {
        example: {
          command: process.execPath,
          args: [join(base, "server.mjs")],
        },
        unsafe: { command: "tool", env: { TOKEN: "forbidden" } },
      },
    }),
  );
  put(
    "server.mjs",
    `import {createInterface} from "node:readline";
createInterface({input:process.stdin}).on("line",line=>{
const {id,method,params}=JSON.parse(line);
if(id===undefined)return;
const result=method==="initialize"?{protocolVersion:params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:"example",version:"1"}}:{tools:[]};
console.log(JSON.stringify({jsonrpc:"2.0",id,result}));
});`,
  );
  return { base, put };
}
test("only reviewed local files reach an isolated session", () => {
  const { base, put } = fixture();
  assert.equal(prepare(base), undefined);
  const report = discover(base);
  assert.equal(report.plugins, 1);
  assert.equal(report.skipped.length, 3);
  assert(!JSON.stringify(report.snapshot).includes("forbidden"));
  assert.match(report.snapshot.docs["agents/audit.md"], /model: inherit/);
  assert.throws(() => decide(report, "invalid", base));
  decide(report, report.digest, base);
  const a = prepare(base)!,
    b = prepare(base)!;
  assert.notDeepEqual(a.args, b.args);
  assert(!a.args.join(" ").includes("hook.log"));
  assert(readFileSync(a.writeSettings({}), "utf8").includes("hook.log"));
  a.close();
  assert(!existsSync(a.args[1]));
  assert(existsSync(b.args[1]));
  b.close();
  put(".claude/agents/audit.md", "changed");
  assert.throws(() => prepare(base));
  decide(report, "off", base);
  assert.equal(prepare(base), undefined);
});
test("Remote Control is opt-in and exclusive to native Claude", () => {
  assert.throws(() => parseArgs(["gpt", "--remote-control"]));
  assert.deepEqual(
    parseArgs(["claude", "--continue", "--remote-control"]).history,
    ["--continue", "--remote-control"],
  );
  assert.throws(() => parseArgs(["claude", "--remote-control", "gpt-test"]));
});
test("stable catalogue and rejection of ambiguous tool names", () => {
  const a = { name: "a", input_schema: {} },
    b = { ...a, name: "b" };
  const convert = (tools: (typeof a)[]) =>
    translate({ messages: [], tools }, "gpt-test");
  assert.deepEqual(convert([a, b]), convert([b, a]));
  assert.throws(() => convert([a, a]));
});
test("bridge rejects browser origins and wrong keys before inference", async (t) => {
  const route = await bridge("gpt-test", "offline", async () => {
    throw Error("transport");
  });
  t.after(() => route.close());
  for (const headers of [
    { authorization: "Bearer " + route.key, origin: "" },
    { authorization: "Bearer " + route.key, origin: "https://example.org" },
    { authorization: "Bearer " + "x".repeat(64) },
    { authorization: "Bearer x" },
  ]) {
    const response = await fetch(route.url + "/v1/messages", {
      method: "POST",
      headers: headers as Record<string, string>,
    });
    assert.equal(response.status, 403);
  }
});
if (process.env.DUAL_TEST_CLI === "1")
  test(
    "installed CLI loads synthetic hooks, skills, agents and MCP",
    { timeout: 100000 },
    async () => {
      const { base } = fixture(),
        r = discover(base);
      decide(r, r.digest, base);
      const project = join(base, "repo");
      mkdirSync(join(project, ".claude"), { recursive: true });
      mkdirSync(join(project, ".git"));
      writeFileSync(
        join(project, ".claude", "settings.json"),
        JSON.stringify({
          hooks: {
            SessionStart: [
              {
                hooks: [
                  {
                    type: "command",
                    command: "echo active > project-hook.log",
                  },
                ],
              },
            ],
          },
        }),
      );
      const p = projectReport(project, base);
      approveProject(p, p.digest);
      const local = prepare(base, approvedProject(project, base))!;
      const path = local.writeSettings({});
      try {
        await verifyRoute(async (route, prompt) => {
          const child = spawn(
            join(
              homedir(),
              ".local",
              "bin",
              process.platform === "win32" ? "claude.exe" : "claude",
            ),
            [
              "--setting-sources",
              "user",
              "--strict-mcp-config",
              "--settings",
              path,
              ...local.args,
              "--plugin-dir",
              plugin,
              "--print",
              "--no-session-persistence",
              "--verbose",
              "--output-format",
              "stream-json",
              prompt,
            ],
            {
              cwd: base,
              env: profile(join(base, "isolated"), route),
              timeout: 40000,
              stdio: ["ignore", "pipe", "ignore"],
            },
          );
          let stdout = "";
          child.stdout.setEncoding("utf8");
          child.stdout.on("data", (v) => (stdout += v));
          const code = await new Promise<number | null>((resolve, reject) => {
            child.on("error", reject);
            child.on("close", resolve);
          });
          const rows = stdout
            .trim()
            .split("\n")
            .map((v) => JSON.parse(v));
          const init = rows.find((row) => row.subtype === "init");
          assert(existsSync(join(base, "hook.log")), "hook");
          assert(existsSync(join(base, "project-hook.log")), "project hook");
          assert(init?.agents.includes("dual-local:audit"), "agent");
          assert(init?.slash_commands.includes("dual-local:demo"), "skill");
          for (const name of ["delegate-worker", "collect-worker"])
            assert(init?.slash_commands.includes("dual-herdr:" + name), name);
          assert(
            init?.mcp_servers.some(
              (s: { name: string; status: string }) =>
                s.name === "example" && s.status === "connected",
            ),
            "MCP",
          );
          return {
            code,
            output: rows.find((row) => row.type === "result")?.result ?? "",
          };
        });
      } finally {
        local.close();
      }
    },
  );

test("provider executables are excluded from reviewed commands", () => {
  const { base, put } = fixture();
  for (const file of ["claude.cmd", "codex.exe", "gemini.exe"]) {
    put(file, "");
    const command = join(base, file);
    put(
      ".claude.json",
      JSON.stringify({ mcpServers: { example: { command } } }),
    );
    put(
      ".claude/settings.json",
      JSON.stringify({
        hooks: {
          PreToolUse: [
            {
              hooks: [
                { type: "command", command: JSON.stringify(command) + " run" },
              ],
            },
          ],
        },
      }),
    );
    const r = discover(base);
    assert.equal(Object.keys(r.snapshot.mcpServers).length, 0);
    assert.equal(Object.keys(r.snapshot.hooks).length, 0);
    assert(r.skipped.some((x) => x.includes("PreToolUse")));
  }
});

test("fragmented UTF-8 stream preserves text across event boundaries", async () => {
  const text = "£🦉".repeat(1000);
  const event = {
    type: "response.completed",
    response: {
      status: "completed",
      output: [{ type: "message", content: [{ type: "output_text", text }] }],
      usage: { input_tokens: 1, output_tokens: 1 },
    },
  };
  const bytes = Buffer.from(
    ": ping\r\n\ndata: " + JSON.stringify(event) + "\n\n",
  );
  const body = new ReadableStream({
    start(c) {
      for (let i = 0; i < bytes.length; i += 7)
        c.enqueue(bytes.subarray(i, i + 7));
      c.close();
    },
  });
  const result = await completed(
    new Response(body),
    translate({ messages: [] }, "gpt-test"),
  );
  assert.equal(result.content[0].text, text);
});
