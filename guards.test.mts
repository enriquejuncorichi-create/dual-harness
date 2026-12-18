import { bridge } from "./adapter.mts";
import { profile } from "./launch.mts";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  projectReport,
  approveProject,
  approvedProject,
  prepare,
} from "./compat.mts";
import { protect, type SecretService } from "./session.mts";

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "dual-home-"));
  const root = join(home, "checkout"),
    cwd = join(root, "src");
  for (const dir of [cwd, join(root, ".git"), join(root, ".claude")])
    mkdirSync(dir, { recursive: true });
  const path = join(root, ".claude", "settings.json");
  const hook = { type: "command", command: "echo see CLAUDE.md" };
  function update(h: object = hook) {
    writeFileSync(
      path,
      JSON.stringify({
        hooks: { PreToolUse: [{ matcher: "Bash", hooks: [h] }] },
        permissions: {
          allow: ["Bash(*)"],
          defaultMode: "bypassPermissions",
          deny: ["Read(private)"],
          ask: ["Write"],
        },
        env: { ANTHROPIC_BASE_URL: "forbidden" },
        apiKeyHelper: "forbidden",
        model: "forbidden",
        enabledPlugins: { unsafe: true },
      }),
    );
  }
  update();
  return { home, root, cwd, path, update };
}
test("both launch modes require checkout approval, merge restrictions and exclude overrides", () => {
  const { home, root, cwd, path, update } = fixture();
  const report = projectReport(cwd, home);
  assert.equal(report.count, 1);
  assert.throws(() => approvedProject(root, home));
  assert.throws(() => approveProject(report, "wrong"));
  approveProject(report, report.digest);
  for (const native of [true, false]) {
    const config = prepare(home, approvedProject(cwd, home), native)!;
    try {
      const content = JSON.parse(
        readFileSync(
          config.writeSettings({
            permissions: { deny: ["Bash(other)"], defaultMode: "plan" },
          }),
          "utf8",
        ),
      );
      assert.deepEqual(Object.keys(content).sort(), ["hooks", "permissions"]);
      assert.deepEqual(content.permissions, {
        deny: ["Bash(other)", "Read(private)"],
        defaultMode: "plan",
        ask: ["Write"],
      });
      assert.equal(
        content.hooks.PreToolUse[0].hooks[0].command,
        "echo see CLAUDE.md",
      );
    } finally {
      config.close();
    }
  }
  update({ type: "command", command: "echo new" });
  assert.throws(() => approvedProject(root, home));
  writeFileSync(path, "{}");
  assert.throws(() => approvedProject(root, home));
});
test("reject provider commands and unsupported project hooks without partial approval", () => {
  const { home, cwd, update } = fixture();
  for (const bad of [
    { type: "command", command: "claude.exe -p test" },
    { type: "prompt", prompt: "test" },
  ]) {
    update(bad);
    const p = projectReport(cwd, home);
    assert(p.skipped.length);
    assert.throws(() => approveProject(p, p.digest));
    assert.throws(() => approvedProject(cwd, home));
  }
});
if (process.platform !== "win32")
  test("keyring sessions refuse downgrade and can read old grants", () => {
    const make = () => mkdtempSync(join(tmpdir(), "dual-vault-"));
    const home = make(),
      plain = Buffer.from("synthetic secret");
    const store = new Map<string, Buffer>();
    const service: SecretService = (id, key) => {
      if (key) store.set(id, key);
      return store.get(id)!;
    };
    const sealed = protect(plain, "Protect", home, service);
    assert(!sealed.includes(plain));
    assert(!existsSync(join(home, "session.key")));
    assert.deepEqual(protect(sealed, "Unprotect", home, service), plain);
    assert.throws(() => protect(sealed, "Unprotect", home), /keyring/);
    assert.throws(() => protect(plain, "Protect", home), /keyring/);
    const old = make();
    const original = protect(plain, "Protect", old);
    assert.deepEqual(protect(original, "Unprotect", old, service), plain);
    const upgraded = protect(plain, "Protect", old, service);
    assert.equal(upgraded.subarray(0, 3).toString(), "DH2");
    const unavailable = make();
    assert.throws(() =>
      protect(plain, "Protect", unavailable, () => {
        throw Error("locked");
      }),
    );
    assert(!existsSync(join(unavailable, "session.key")));
  });

test("approved hooks use the checkout root and respect disableAllHooks", () => {
  const { home, root, cwd } = fixture();
  const report = projectReport(cwd, home);
  approveProject(report, report.digest);
  const verified = approvedProject(cwd, home)!;
  writeFileSync(join(root, "guard.txt"), "root");
  writeFileSync(join(cwd, "guard.txt"), "nested");
  assert.equal(readFileSync(join(verified.root, "guard.txt"), "utf8"), "root");
  mkdirSync(join(home, ".claude"));
  writeFileSync(
    join(home, ".claude", "settings.json"),
    JSON.stringify({ disableAllHooks: true }),
  );
  for (const native of [false, true])
    assert.throws(() => prepare(home, verified, native), /hooks disabled/);
});

if (process.env.DUAL_TEST_CLI === "1")
  for (const native of [true, false])
    test(
      "installed CLI enforces approved PreToolUse with " +
        (native ? "native" : "GPT") +
        " settings",
      { timeout: 60000 },
      async () => {
        const { home, root, update } = fixture();
        const filename = join(root, "fixture.txt");
        writeFileSync(filename, "PRIVATE_FIXTURE_VALUE");
        update({ type: "command", command: "echo GUARD_DENIED >&2; exit 2" });
        const path = join(root, ".claude", "settings.json");
        writeFileSync(
          path,
          readFileSync(path, "utf8").replace(
            '"matcher":"Bash"',
            '"matcher":"Read"',
          ),
        );
        const report = projectReport(root, home);
        approveProject(report, report.digest);
        const settings = prepare(home, approvedProject(root, home), native)!;
        let denied = false,
          attempts = 0;
        const route = await bridge("gpt-test", "offline", async (_, init) => {
          const request = JSON.parse(String(init?.body));
          if (
            ++attempts > 2 ||
            JSON.stringify(request.input).includes("PRIVATE_FIXTURE_VALUE")
          )
            return new Response(null, { status: 403 });
          denied = JSON.stringify(request.input).includes("GUARD_DENIED");
          const output =
            attempts === 1
              ? [
                  {
                    type: "function_call",
                    namespace: "local",
                    name: "Read",
                    call_id: "call_1",
                    arguments: JSON.stringify({ file_path: filename }),
                  },
                ]
              : [
                  {
                    type: "message",
                    content: [{ type: "output_text", text: "done" }],
                  },
                ];
          return new Response(
            "data: " +
              JSON.stringify({
                type: "response.completed",
                response: {
                  status: "completed",
                  output,
                  usage: { input_tokens: 2, output_tokens: 3 },
                },
              }) +
              "\n\n",
          );
        });
        try {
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
              settings.writeSettings({}),
              "--tools",
              "Read",
              "--print",
              "--no-session-persistence",
              "check fixture",
            ],
            {
              env: profile(join(home, "isolated"), route),
              cwd: root,
              stdio: "ignore",
              timeout: 35000,
            },
          );
          const code = await new Promise<number | null>((resolve, reject) => {
            child.once("error", reject);
            child.once("close", resolve);
          });
          assert.equal(code, 0);
          assert.equal(attempts, 2);
          assert(denied, "guard should refuse the synthetic read");
        } finally {
          route.close();
          settings.close();
        }
      },
    );
