import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import {
  profile,
  isClaude,
  preferences,
  gptDisplay,
  modelAgents,
} from "./launch.mts";
import { render } from "./status.mts";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { bridge, translate } from "./adapter.mts";
import { allowance } from "./session.mts";
import { checkGrant, identity } from "./login.mts";
import { verifyRoute, liveCheck, type Probe } from "./verify.mts";

test("picker and named agents use the same account catalogue", () => {
  const ids = ["gpt-example-a", "gpt-example-b"];
  const { settings } = gptDisplay(ids[0], ids);
  assert.deepEqual(
    settings.modelPicker.options.map((row) => row.model),
    ids,
  );
  assert.equal(modelAgents(ids)["gpt-example-b"].model, ids[1]);
  assert.equal(modelAgents(ids)["gpt-example-a"].model, ids[0]);
  assert.match(render({ model: { id: ids[1] } }, ids[0]), /gpt-example-b/);
  assert.throws(() => gptDisplay(ids[0], [...ids, "opus"]));
});

test("interactive requests switch within a session and reject all other models", async (t) => {
  const ids = ["gpt-example-a", "gpt-example-b"];
  const seen: string[] = [];
  const route = await bridge(
    ids[0],
    "offline",
    async (_, init) => {
      seen.push(JSON.parse(String(init?.body)).model);
      return result([
        { type: "message", content: [{ type: "output_text", text: "OK" }] },
      ]);
    },
    ids,
  );
  t.after(() => route.close());
  for (const model of [...ids, ids[0]])
    assert.equal((await send(route, { ...prompt, model })).status, 200);
  for (const model of ["gpt-unlisted", "claude-opus-5-5", undefined])
    assert.equal((await send(route, { ...prompt, model })).status, 400);
  assert.deepEqual(seen, [...ids, ids[0]]);
});

test("GPT display tracks the selected route independently of Claude's billing and model labels", () => {
  const model = "gpt-example-a";
  const { settings, env } = gptDisplay(model);
  assert.deepEqual(settings.availableModels, [model]);
  assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, model);
  assert.equal(env.CLAUDE_CODE_SUBAGENT_MODEL, undefined);
  assert.throws(() => gptDisplay("gpt-x; whoami"));
  const output = render(
    { model: { display_name: "Opus" }, cost: { total_cost_usd: 123 } },
    model,
  );
  assert.match(output, /ChatGPT plan/);
  assert.ok(output.includes(model));
  assert.doesNotMatch(output, /Opus|123/);
});

test("live probe sends only synthetic input and rejects quota errors and wrong answers", async () => {
  const client: Probe = async (route, content) => {
    const response = await send(route, {
      messages: [{ role: "user", content }],
      system: "private context",
    });
    return response.ok
      ? { code: 0, output: (await response.json()).content[0].text }
      : { code: 1, output: "" };
  };
  const mock: typeof fetch = async (_, init) => {
    const payload = String(init?.body);
    assert.ok(!payload.includes("private context"));
    const { input } = JSON.parse(payload);
    assert.equal(input.length, 1);
    assert.match(input[0].content, /^[a-f0-9-]{36}$/);
    return result([
      {
        type: "message",
        content: [{ type: "output_text", text: input[0].content }],
      },
    ]);
  };
  assert.equal(
    (await liveCheck(client, "gpt-test", "offline", mock)).attempts,
    1,
  );
  await assert.rejects(
    liveCheck(
      client,
      "gpt-test",
      "offline",
      async () => new Response(null, { status: 429 }),
    ),
  );
  await assert.rejects(
    liveCheck(
      async (r, p) => {
        await client(r, p);
        return { code: 0, output: "wrong" };
      },
      "gpt-test",
      "offline",
      mock,
    ),
  );
});

test("shared settings retain restrictions and exclude executable hooks, grants and routes", () => {
  const safe = preferences({
    editorMode: "vim",
    env: { ANTHROPIC_BASE_URL: "bad" },
    apiKeyHelper: "bad",
    hooks: { Stop: "bad" },
    permissions: { allow: ["bad"], deny: ["Read(.env)"], ask: ["Bash"] },
  });
  assert.deepEqual(safe, {
    editorMode: "vim",
    permissions: { deny: ["Read(.env)"], ask: ["Bash"] },
  });
});

const prompt = {
  model: "claude-haiku",
  messages: [{ role: "user", content: "hello" }],
};
for (const final of ["Hello", "Other", null])
  test(
    "text preview validates completion " + String(final),
    { timeout: 5000 },
    async (t) => {
      let wire!: ReadableStreamDefaultController<Uint8Array>;
      const encoder = new TextEncoder();
      const push = (value: unknown) =>
        wire.enqueue(encoder.encode("data: " + JSON.stringify(value) + "\n\n"));
      let upstream = 0;
      const route = await bridge("gpt-test", "test", async () => {
        upstream++;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              wire = c;
              push({
                type: "response.output_item.added",
                item: { type: "message", id: "m1" },
              });
              push({
                type: "response.output_text.delta",
                item_id: "m1",
                content_index: 0,
                delta: "Hel",
              });
              push({
                type: "response.function_call_arguments.delta",
                delta: "unverified_arg",
              });
            },
          }),
        );
      });
      t.after(() => route.close());
      const response = await send(route, { ...prompt, stream: true });
      const reader = response.body!.getReader(),
        decoder = new TextDecoder();
      let text = "";
      while (!text.includes("Hel")) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false);
        text += decoder.decode(chunk.value);
      }
      if (final)
        push({
          type: "response.completed",
          response: {
            status: "completed",
            output: [
              {
                type: "message",
                content: [{ type: "output_text", text: final }],
              },
            ],
            usage: {
              input_tokens: 33,
              input_tokens_details: { cached_tokens: 20 },
              output_tokens: 4,
            },
          },
        });
      wire.close();
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        text += decoder.decode(chunk.value);
      }
      assert.doesNotMatch(text, /unverified_arg|input_json_delta/);
      if (final === "Hello") {
        assert.match(text, /"cache_read_input_tokens":20/);
        assert.match(text, /"input_tokens":13/);
        assert.match(text, /message_stop/);
        assert.match(text, /"text":"lo"/);
        assert.equal(text.match(/"text":"Hel"/g)?.length, 1);
      } else {
        assert.match(text, /event: error/);
        assert.doesNotMatch(text, /message_stop/);
        assert.equal((await send(route)).status, 502);
      }
      assert.equal(upstream, 1);
    },
  );
test("Keep native effort, clipboard and Read images without downloading URLs", () => {
  const img = {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
  };
  const req = translate(
    {
      output_config: { effort: "high" },
      messages: [
        {
          role: "user",
          content: [
            img,
            { type: "tool_result", tool_use_id: "read", content: [img] },
          ],
        },
      ],
    },
    "gpt-a",
  );
  assert.equal(req.reasoning?.effort, "high");
  assert.deepEqual(req.input[0].content, req.input[1].output);
  assert.match(JSON.stringify(req.input[0]), /data:image\/png;base64,/);
  for (const source of [
    { type: "url", url: "https://example.com" },
    { ...img.source, data: "broken!" },
    { ...img.source, media_type: "text/html" },
  ])
    assert.throws(() =>
      translate(
        { messages: [{ role: "user", content: [{ type: "image", source }] }] },
        "gpt-a",
      ),
    );
});
test("preserve interleaved Claude Code reminders as developer input", () => {
  const request = translate(
    {
      messages: [
        ...prompt.messages,
        { role: "system", content: [{ type: "text", text: "Reminder" }] },
      ],
    },
    "gpt-test",
  );
  assert.deepEqual(request.input[1], {
    role: "developer",
    content: "Reminder",
  });
});

for (const [expected, makeResponse] of [
  ["upstream returned", () => new Response("CANARY", { status: 502 })],
  [
    "connection failed",
    () => {
      throw Error("CANARY");
    },
  ],
  [
    "timed out",
    () => {
      throw new DOMException("CANARY", "TimeoutError");
    },
  ],
  [
    "ended before completion",
    () => new Response('data: {"type":"response.created"}\n\n'),
  ],
  [
    "incomplete or failed",
    () =>
      new Response('data: {"type":"response.failed","detail":"CANARY"}\n\n'),
  ],
  ["Invalid GPT event", () => new Response("data: CANARY\n\n")],
] as const)
  test("safe GPT diagnosis: " + expected, async (t) => {
    let calls = 0;
    const route = await bridge("gpt-test", "fake", async () => {
      calls++;
      return makeResponse();
    });
    t.after(() => route.close());
    for (const stream of [true, false]) {
      const response = await send(route, { ...prompt, stream });
      assert.equal(response.status, 502);
      const text = await response.text();
      assert.ok(text.includes(expected), text);
      assert.doesNotMatch(text, /CANARY/);
    }
    assert.equal(calls, 1);
  });
test("a failed stream cannot trigger a second identical non-streaming inference", async (t) => {
  let calls = 0;
  const route = await bridge("gpt-test", "offline", async () => {
    calls++;
    return new Response("data: {}\n\n");
  });
  t.after(() => route.close());
  assert.equal((await send(route, { ...prompt, stream: true })).status, 502);
  assert.equal((await send(route, prompt)).status, 502);
  assert.equal(calls, 1);
  await send(route, { messages: [{ role: "user", content: "changed" }] });
  assert.equal(calls, 2);
});

test("local probe must receive the unpredictable reply and honour refusals", async () => {
  await verifyRoute(async (route, content) => {
    const response = await send(route, {
      messages: [{ role: "user", content }],
    });
    return response.ok
      ? { code: 0, output: (await response.json()).content[0].text }
      : { code: 1, output: "" };
  });
  await assert.rejects(
    verifyRoute(async () => ({ code: 0, output: "guessed" })),
  );
});
const send = (
  session: { url: string; key: string },
  body: unknown = prompt,
  key = session.key,
  path = "/v1/messages?beta=true",
) =>
  fetch(session.url + path, {
    method: "POST",
    headers: { authorization: "Bearer " + key },
    body: JSON.stringify(body),
  });
function result(output: unknown[]) {
  return new Response(
    "data: " +
      JSON.stringify({
        type: "response.completed",
        response: {
          status: "completed",
          output,
          usage: { input_tokens: 3, output_tokens: 2 },
        },
      }) +
      "\n\n",
  );
}
test("allow-listed environment excludes inherited providers, proxies and key helpers", () => {
  const source = {
    Path: "ok",
    ANTHROPIC_API_KEY: "bad",
    ANTHROPIC_BASE_URL: "bad",
    CLAUDE_CODE_OAUTH_TOKEN: "bad",
    OPENAI_API_KEY: "bad",
    HTTPS_PROXY: "bad",
    NODE_OPTIONS: "bad",
    CLAUDE_CODE_USE_BEDROCK: "bad",
  };
  const a = profile("a", undefined, source),
    b = profile("b", { url: "loop", key: "local" }, source);
  assert.ok(!JSON.stringify([a, b]).includes("bad"));
  assert.equal(a.ANTHROPIC_BASE_URL, undefined);
  assert.equal(b.ANTHROPIC_BASE_URL, "loop");
  assert.notEqual(a.CLAUDE_CONFIG_DIR, b.CLAUDE_CONFIG_DIR);
});
test("Claude subscription status fails closed", () => {
  const ok = {
    loggedIn: true,
    apiProvider: "firstParty",
    authMethod: "claude.ai",
    subscriptionType: "max",
    configDirectory: "a",
  };
  assert.ok(isClaude(ok, "a"));
  for (const change of [
    { loggedIn: false },
    { authMethod: "api_key" },
    { apiProvider: "thirdParty" },
    { configDirectory: "b" },
    { subscriptionType: null },
  ])
    assert.ok(!isClaude({ ...ok, ...change }, "a"));
});
test("plan permission required, key rejected", () => {
  const ok = {
    scope: "resource.invoke chatgpt.tokens.use.direct",
    token_type: "Bearer",
    access_token: "opaque",
  };
  checkGrant(ok);
  assert.throws(() => checkGrant({ ...ok, scope: "openid resource.invoke" }));
  assert.throws(() => checkGrant({ ...ok, access_token: "sk-fake" }));
});
test("signed identity binds nonce, client, issuer and expiry", () => {
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const keys = [{ ...pair.publicKey.export({ format: "jwk" }), kid: "test" }];
  const enc = (v: unknown) =>
    Buffer.from(JSON.stringify(v)).toString("base64url");
  function token(changes: object) {
    const data =
      enc({ kid: "test", alg: "RS256" }) +
      "." +
      enc({
        sub: "u",
        aud: "client",
        nonce: "abc",
        iss: "https://auth.openai.com",
        exp: Date.now() / 1000 + 100,
        ...changes,
      });
    return (
      data +
      "." +
      sign("RSA-SHA256", Buffer.from(data), pair.privateKey).toString(
        "base64url",
      )
    );
  }
  assert.ok(identity(token({}), keys, "client", "abc"));
  for (const change of [
    { exp: 0 },
    { nonce: "wrong" },
    { aud: "wrong" },
    { iss: "wrong" },
  ])
    assert.throws(() => identity(token(change), keys, "client", "abc"));
  assert.throws(() => identity(token({}) + "xx", keys, "client", "abc"));
});
test("parallel listeners pin route and model, reject each other and unknown paths", async (t) => {
  let calls = 0;
  const sessions = await Promise.all(
    Array.from({ length: 12 }, async (_, i) => {
      const s = await bridge("gpt-" + i, "token" + i, async (url, init) => {
        calls++;
        assert.equal(url, "https://api.openai.com/v1/responses");
        assert.equal(init?.redirect, "error");
        assert.equal(
          new Headers(init?.headers).get("authorization"),
          "Bearer token" + i,
        );
        const body = JSON.parse(String(init?.body));
        assert.equal(body.model, "gpt-" + i);
        assert.equal(body.store, false);
        assert.equal(body.stream, true);
        return result([
          {
            type: "message",
            content: [{ type: "output_text", text: "ok" + i }],
          },
        ]);
      });
      t.after(() => s.close());
      return s;
    }),
  );
  await Promise.all(
    sessions.map(async (s, i) => {
      assert.equal(
        (await send(s, prompt, sessions[(i + 1) % sessions.length].key)).status,
        403,
      );
      assert.equal((await send(s, prompt, s.key, "/other")).status, 404);
      assert.equal((await (await send(s)).json()).content[0].text, "ok" + i);
    }),
  );
  assert.equal(calls, 12);
});
test("tool round trip and SSE", async (t) => {
  const s = await bridge("gpt-test", "fake", async () =>
    result([
      {
        type: "function_call",
        namespace: "local",
        name: "Read",
        call_id: "call_1",
        arguments: '{"path":"file"}',
      },
    ]),
  );
  t.after(() => s.close());
  const tools = [{ name: "Read", input_schema: { type: "object" } }];
  const msg = await (await send(s, { ...prompt, tools })).json();
  assert.equal(msg.stop_reason, "tool_use");
  const next = translate(
    {
      tools,
      messages: [
        msg,
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "call_1", content: "done" },
          ],
        },
      ],
    },
    "gpt-test",
  );
  assert.equal(next.input[0].call_id, next.input[1].call_id);
  assert.equal(next.input[1].output, "done");
  const stream = await (
    await send(s, { ...prompt, tools, stream: true })
  ).text();
  assert.match(stream, /input_json_delta/);
  assert.match(stream, /message_stop/);
});
for (const status of [401, 403, 429, 500, 502])
  test("no fallback on " + status, async (t) => {
    let calls = 0;
    const s = await bridge("gpt-test", "fake", async () => {
      calls++;
      return new Response("private", { status });
    });
    t.after(() => s.close());
    const res = await send(s);
    assert.equal(res.status, status);
    assert.ok(!(await res.text()).includes("private"));
    assert.equal(calls, 1);
  });
for (const sse of [false, true])
  test(
    "App quota stops subsequent model and background requests " + sse,
    async (t) => {
      const ids = ["gpt-a", "gpt-b"];
      const error = {
        code: "subscription_sharing_usage_limit_exceeded",
        message: "private",
      };
      let calls = 0;
      const listener = await bridge(
        ids[0],
        "fake",
        async () => {
          calls++;
          return sse
            ? new Response(
                "data: " +
                  JSON.stringify({
                    type: "response.failed",
                    response: { error },
                  }) +
                  "\n\n",
              )
            : Response.json({ error }, { status: 429 });
        },
        ids,
      );
      t.after(() => listener.close());
      for (const model of ids) {
        const res = await send(listener, { ...prompt, model });
        assert.equal(res.status, 429);
        const msg = await res.text();
        assert.match(msg, /allowance reached/);
        assert.doesNotMatch(msg, /private/);
      }
      assert.equal(calls, 1);
    },
  );
test("A quota refusal stops siblings and restarts, including requests waiting on renewal", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dh-allowance-"));
  const bind = () => {
    const store = allowance(dir);
    return { paused: store.bind(), pause: store.pause };
  };
  let calls = 0;
  const transport = async () => {
    calls++;
    return Response.json(
      { error: { code: "subscription_sharing_usage_limit_exceeded" } },
      { status: 403 },
    );
  };
  let release!: (value: string) => void, ready!: () => void;
  const wait = new Promise<string>((resolve) => (release = resolve));
  const started = new Promise<void>((resolve) => (ready = resolve));
  const a = await bridge("gpt-a", "fake", transport, undefined, bind());
  const b = await bridge(
    "gpt-b",
    () => {
      ready();
      return wait;
    },
    transport,
    undefined,
    bind(),
  );
  t.after(() => {
    a.close();
    b.close();
  });
  const request = send(b, prompt);
  await started;
  assert.equal((await send(a, prompt)).status, 429);
  release("fake");
  assert.equal((await request).status, 429);
  assert.equal(calls, 1);
  const q = allowance(dir),
    before = q.read();
  assert.equal(bind().paused(), true);
  await q.pause();
  await assert.rejects(q.resume(before.id));
  const previous = bind();
  await q.resume(q.read().id);
  assert.equal(previous.paused(), true);
  assert.equal(bind().paused(), false);
});
test("API keys cannot cross the transport boundary", async (t) => {
  let calls = 0;
  const route = await bridge("gpt-a", "sk-reject", async () => {
    calls++;
    return new Response();
  });
  t.after(() => route.close());
  assert.equal((await send(route, prompt)).status, 401);
  assert.equal(calls, 0);
});
test("unsupported inputs and partial streams fail closed", async (t) => {
  let calls = 0;
  const s = await bridge("gpt-test", "fake", async () => {
    calls++;
    return new Response('data: {"type":"response.created"}\n\n');
  });
  t.after(() => s.close());
  assert.equal(
    (await send(s, { ...prompt, tools: [{ type: "web_search" }] })).status,
    400,
  );
  assert.equal((await send(s, prompt)).status, 502);
  assert.equal(calls, 1);
});
