import { createServer, type Server } from "node:http";
import {
  timingSafeEqual,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";

type Dict = Record<string, unknown>;
function object(value: unknown): Dict {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("object");
  return value as Dict;
}
function str(value: unknown): string {
  if (typeof value !== "string") throw Error("string");
  return value;
}
function list(value: unknown): Dict[] {
  if (!Array.isArray(value)) throw Error("array");
  return value.map(object);
}
function plain(value: unknown, toolResult = false): string {
  if (typeof value === "string") return value;
  return list(value)
    .map((b) => {
      if (toolResult && b.type === "tool_reference") {
        const name = str(b.tool_name);
        if (!/^[A-Za-z0-9_.:-]{1,256}$/.test(name))
          throw Error("Invalid tool reference");
        // The CLI sends the actual schema in tools on this same request.
        // The reference is data and cannot introduce a callable tool.
        return "Tool reference: " + name;
      }
      if (b.type !== "text") throw Error("unsupported block");
      return str(b.text);
    })
    .join("\n");
}

// Never download a URL from a prompt. Only images already supplied by the CLI
// can cross the adapter. Use the same representation for Read screenshots.
function picture(block: Dict) {
  const source = object(block.source),
    mime = str(source.media_type),
    data = str(source.data);
  if (
    source.type !== "base64" ||
    !/^image\/(png|jpeg|gif|webp)$/.test(mime) ||
    !data ||
    data.length > 7500000 ||
    Buffer.from(data, "base64").toString("base64") !== data
  )
    throw Error("Unsupported image");
  return {
    type: "input_image",
    image_url: "data:" + mime + ";base64," + data,
    detail: "auto",
  };
}
function toolOutput(block: Dict) {
  const value = block.content ?? "",
    error = block.is_error ? "Error: " : "";
  if (
    !Array.isArray(value) ||
    !list(value).some((item) => item.type === "image")
  )
    return error + plain(value, true);
  return [
    ...(error ? [{ type: "input_text", text: error }] : []),
    ...list(value).map((item) =>
      item.type === "image"
        ? picture(item)
        : { type: "input_text", text: plain([item], true) },
    ),
  ];
}
export function translate(body: Dict, model: string) {
  const effort = body.output_config
    ? object(body.output_config).effort
    : undefined;
  if (
    effort !== undefined &&
    !(
      typeof effort === "string" &&
      ["low", "medium", "high", "xhigh", "max"].includes(effort)
    )
  )
    throw Error("Unsupported effort");
  if (
    body.output_format ||
    (body.output_config && object(body.output_config).format) ||
    (body.tool_choice && object(body.tool_choice).type !== "auto")
  )
    throw Error("unsupported options");
  const tools = list(body.tools ?? []).map((t) => {
    if (t.type && t.type !== "custom") throw Error("hosted tool");
    return {
      type: "function",
      name: str(t.name),
      description: str(t.description ?? ""),
      parameters: object(t.input_schema),
      strict: false,
    };
  });
  // Keep repeated tool prefixes stable even if discovery order changes.
  tools.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  if (tools.some((t, i) => i > 0 && tools[i - 1].name === t.name))
    throw Error("duplicate tool");
  const input: Dict[] = [];
  for (const m of list(body.messages)) {
    // Claude Code can interleave system reminders. Keep their position in history.
    if (m.role === "system") {
      input.push({ role: "developer", content: plain(m.content) });
      continue;
    }
    if (m.role !== "user" && m.role !== "assistant") throw Error("role");
    const blocks =
      typeof m.content === "string"
        ? [{ type: "text", text: m.content }]
        : list(m.content);
    for (const b of blocks) {
      if (b.type === "text") input.push({ role: m.role, content: str(b.text) });
      else if (b.type === "image" && m.role === "user")
        input.push({ role: "user", content: [picture(b)] });
      else if (b.type === "tool_use" && m.role === "assistant")
        input.push({
          type: "function_call",
          name: str(b.name),
          namespace: "local",
          call_id: str(b.id),
          arguments: JSON.stringify(object(b.input)),
        });
      else if (b.type === "tool_result" && m.role === "user")
        input.push({
          type: "function_call_output",
          call_id: str(b.tool_use_id),
          output: toolOutput(b),
        });
      else throw Error("unsupported input");
    }
  }
  return {
    model,
    store: false,
    stream: true,
    ...(effort ? { reasoning: { effort } } : {}),
    instructions: plain(body.system ?? ""),
    input,
    tools: tools.length
      ? [
          {
            type: "namespace",
            name: "local",
            description: "Tools run by Claude Code",
            tools,
          },
        ]
      : [],
  };
}

const limitCode = "subscription_sharing_usage_limit_exceeded";
class PlanLimit extends Error {}
// Never echo provider payloads, tool arguments or exception messages into the transcript.
function routeProblem(error: unknown, reading: boolean) {
  if (error instanceof Error && error.name === "TimeoutError")
    return "GPT request timed out";
  if (!reading) return "GPT connection failed before response headers";
  if (error instanceof SyntaxError)
    return "Invalid GPT event or tool arguments";
  if (error instanceof Error) {
    switch (error.message) {
      case "empty":
      case "missing completion":
        return "GPT stream ended before completion";
      case "incomplete":
      case "status":
        return "GPT reported an incomplete or failed response";
      case "Stream mismatch":
        return "GPT preview differed from final text";
      case "unexpected output":
      case "unsupported output":
      case "no output":
        return "Unsupported GPT output";
    }
  }
  return "GPT stream interrupted or invalid";
}
function isPlanLimit(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const v = value as Dict;
  return (
    v.code === limitCode ||
    v.type === limitCode ||
    [v.error, v.detail].some(
      (e) =>
        e &&
        typeof e === "object" &&
        ((e as Dict).code === limitCode || (e as Dict).type === limitCode),
    )
  );
}
// Show the first text block as it arrives. Function calls stay buffered until
// response.completed validates every argument and tool against this request.
export async function completed(
  response: Response,
  request: ReturnType<typeof translate>,
  preview?: (text: string) => void,
) {
  if (!response.body) throw Error("empty");
  const fragments: string[] = [];
  let length = 0;
  const decoder = new TextDecoder();
  let firstMessage: string | undefined;
  let skipPreview = false;
  for await (const bytes of response.body) {
    const chunk = decoder.decode(bytes, { stream: true });
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf("\n", start);
      const part = chunk.slice(start, end < 0 ? undefined : end);
      length += part.length;
      if (length > 32 * 1024 * 1024) throw Error("oversized SSE event");
      if (end < 0) {
        fragments.push(part);
        break;
      }
      const line = (fragments.length ? fragments.join("") + part : part).trim();
      fragments.length = 0;
      length = 0;
      start = end + 1;
      if (!line.startsWith("data:")) continue;
      const event = object(JSON.parse(line.slice(5)));
      if (isPlanLimit(event) || isPlanLimit(event.response))
        throw new PlanLimit();
      if (
        ["error", "response.failed", "response.incomplete"].includes(
          str(event.type),
        )
      )
        throw Error("incomplete");
      if (event.type === "response.output_item.added" && !firstMessage) {
        const item = object(event.item);
        if (item.type === "message" && typeof item.id === "string")
          firstMessage = item.id;
        else if (item.type !== "reasoning") skipPreview = true;
      }
      if (
        preview &&
        !skipPreview &&
        firstMessage &&
        event.type === "response.output_text.delta" &&
        event.item_id === firstMessage &&
        event.content_index === 0
      )
        preview(str(event.delta));
      if (event.type !== "response.completed") continue;
      const result = object(event.response);
      if (result.status !== "completed") throw Error("status");
      const content: Dict[] = [];
      for (const item of list(result.output)) {
        if (item.type === "reasoning") continue;
        if (item.type === "message") {
          for (const b of list(item.content)) {
            if (b.type !== "output_text") throw Error("unsupported output");
            content.push({ type: "text", text: str(b.text) });
          }
        } else if (
          item.type === "function_call" &&
          item.namespace === "local" &&
          request.tools[0]?.tools.some((t) => t.name === item.name)
        ) {
          content.push({
            type: "tool_use",
            name: item.name,
            id: str(item.call_id),
            input: object(JSON.parse(str(item.arguments))),
          });
        } else throw Error("unexpected output");
      }
      if (!content.length) throw Error("no output");
      const usage = object(result.usage);
      const cached = (
        usage.input_tokens_details as { cached_tokens?: number } | undefined
      )?.cached_tokens;
      const cacheRead =
        typeof cached === "number" &&
        Number.isSafeInteger(cached) &&
        cached >= 0 &&
        typeof usage.input_tokens === "number" &&
        cached <= usage.input_tokens
          ? cached
          : 0;
      return {
        id: "msg_" + randomUUID(),
        type: "message",
        role: "assistant",
        model: request.model,
        content,
        stop_reason: content.some((b) => b.type === "tool_use")
          ? "tool_use"
          : "end_turn",
        stop_sequence: null,
        usage: {
          input_tokens:
            typeof usage.input_tokens === "number"
              ? usage.input_tokens - cacheRead
              : usage.input_tokens,
          ...(cacheRead ? { cache_read_input_tokens: cacheRead } : {}),
          output_tokens: usage.output_tokens,
        },
      };
    }
  }
  throw Error("missing completion");
}

const send = (type: string, data: Dict) =>
  "event: " + type + "\ndata: " + JSON.stringify({ type, ...data }) + "\n\n";
export function events(
  message: Awaited<ReturnType<typeof completed>>,
  shown = "",
) {
  let out = shown
    ? ""
    : send("message_start", {
        message: {
          ...message,
          content: [],
          stop_reason: null,
          usage: { ...message.usage, output_tokens: 0 },
        },
      });
  message.content.forEach((b, index) => {
    if (index === 0 && shown) {
      if (
        b.type !== "text" ||
        typeof b.text !== "string" ||
        !b.text.startsWith(shown)
      )
        throw Error("Stream mismatch");
      if (b.text.length > shown.length)
        out += send("content_block_delta", {
          index,
          delta: { type: "text_delta", text: b.text.slice(shown.length) },
        });
      out += send("content_block_stop", { index });
      return;
    }
    const tool = b.type === "tool_use";
    out += send("content_block_start", {
      index,
      content_block: tool ? { ...b, input: {} } : { type: "text", text: "" },
    });
    out += send("content_block_delta", {
      index,
      delta: tool
        ? { type: "input_json_delta", partial_json: JSON.stringify(b.input) }
        : { type: "text_delta", text: b.text },
    });
    out += send("content_block_stop", { index });
  });
  return (
    out +
    send("message_delta", {
      delta: { stop_reason: message.stop_reason, stop_sequence: null },
      usage: message.usage,
    }) +
    send("message_stop", {})
  );
}

export async function listen(server: Server) {
  await new Promise<void>((resolve, reject) =>
    server.once("error", reject).listen(0, "127.0.0.1", resolve),
  );
  const address = server.address();
  if (!address || typeof address === "string") throw Error("listener");
  return "http://127.0.0.1:" + address.port;
}

export type AllowanceGuard = {
  paused: () => boolean;
  pause: () => Promise<void>;
};
export async function bridge(
  model: string,
  token: string | (() => Promise<string>),
  transport: typeof fetch = fetch,
  choices?: readonly string[],
  guard?: AllowanceGuard,
) {
  const permitted = new Set(choices ?? [model]);
  if (
    !permitted.has(model) ||
    [...permitted].some((id) => !/^gpt-[\w.-]+$/.test(id))
  )
    throw Error("Invalid GPT catalogue");
  const key = randomBytes(32).toString("hex");
  const expected = Buffer.from("Bearer " + key);
  const failures = new Map<
    string,
    { status: number; until: number; detail?: string }
  >();
  const running = new Set<string>();
  let exhausted = false;
  const pauseMessage =
    "ChatGPT app allowance reached. GPT requests paused. Check ChatGPT Settings > Usage. Keep credits off. Relaunch dual-gpt after reset.";
  const server = createServer(async (req, res) => {
    let detail: string | undefined;
    let reading = false;
    const fail = (status: number, reason = detail) =>
      res
        .writeHead(status, {
          "content-type": "application/json",
          "x-should-retry": "false",
        })
        .end(
          JSON.stringify({
            type: "error",
            error: {
              type:
                status === 429 ? "rate_limit_error" : "invalid_request_error",
              message:
                status === 429 && exhausted
                  ? pauseMessage
                  : status === 401
                    ? "ChatGPT sign-in unavailable. Run bun login.mts --check. No fallback."
                    : status === 429
                      ? "ChatGPT rate limit reached. Check Usage before retrying. No fallback."
                      : (reason ?? "GPT route stopped") +
                        " (" +
                        status +
                        "). No fallback.",
            },
          }),
        );
    const supplied = Buffer.from(req.headers.authorization ?? "");
    if (
      req.headers.origin !== undefined ||
      supplied.length !== expected.length ||
      !timingSafeEqual(supplied, expected)
    )
      return fail(403);
    if (req.method !== "POST" || req.url?.split("?")[0] !== "/v1/messages")
      return fail(404);
    if (exhausted) return fail(429);
    let status = 400;
    let active: string | undefined;
    const remember = (code: number) => {
      if (!active) return;
      if (failures.size >= 64) failures.delete(failures.keys().next().value!);
      failures.set(active, { status: code, until: Date.now() + 60000, detail });
    };
    const abort = new AbortController();
    res.once("close", () => abort.abort());
    try {
      let raw = "";
      req.setEncoding("utf8");
      for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 16000000) return fail(413);
      }
      const body = object(JSON.parse(raw));
      // Only the interactive session may select another model from its OAuth catalogue.
      // Fixed probes retain the pinned model regardless of Claude's local aliases.
      const selected = choices ? str(body.model) : model;
      if (!permitted.has(selected)) return fail(400);
      const request = translate(body, selected);
      // A stream failure can prompt a second, non-streamed Claude Code request.
      const payload = JSON.stringify(request);
      const digest = createHash("sha256").update(payload).digest("hex");
      const previous = failures.get(digest);
      if (previous && previous.until > Date.now())
        return fail(previous.status, previous.detail);
      if (running.has(digest)) return fail(409);
      failures.delete(digest);
      active = digest;
      running.add(digest);
      status = 401;
      if (guard?.paused()) {
        exhausted = true;
        return fail(429);
      }
      const access = typeof token === "string" ? token : await token();
      if (
        !access ||
        /^\s*sk-/i.test(access) ||
        access.trim() !== access ||
        /[\r\n]/.test(access)
      )
        throw Error("Invalid access");
      if (exhausted || guard?.paused()) {
        exhausted = true;
        return fail(429);
      }
      if (abort.signal.aborted) return;
      status = 502;
      const response = await transport("https://api.openai.com/v1/responses", {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(300000)]),
        headers: {
          authorization: "Bearer " + access,
          "content-type": "application/json",
        },
        body: payload,
      });
      if (!response.ok) {
        status = response.status >= 400 ? response.status : 502;
        if (status >= 500) detail = "GPT upstream returned an HTTP error";
        if ([400, 402, 403, 429].includes(status)) {
          const body = await response.json().catch(() => null);
          if (isPlanLimit(body)) throw new PlanLimit();
        }
        if (!response.bodyUsed)
          await response.body?.cancel().catch(() => undefined);
        remember(status);
        return fail(status);
      }
      reading = true;
      let shown = "";
      const preview = (text: string) => {
        if (!text || res.destroyed) return;
        if (!shown) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(
            send("message_start", {
              message: {
                id: "msg_" + randomUUID(),
                type: "message",
                role: "assistant",
                model: selected,
                content: [],
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: 0, output_tokens: 0 },
              },
            }),
          );
          res.write(
            send("content_block_start", {
              index: 0,
              content_block: { type: "text", text: "" },
            }),
          );
        }
        shown += text;
        res.write(
          send("content_block_delta", {
            index: 0,
            delta: { type: "text_delta", text },
          }),
        );
      };
      const message = await completed(
        response,
        request,
        body.stream ? preview : undefined,
      );
      if (!res.headersSent)
        res.writeHead(200, {
          "content-type": body.stream
            ? "text/event-stream"
            : "application/json",
        });
      res.end(body.stream ? events(message, shown) : JSON.stringify(message));
    } catch (error) {
      if (error instanceof PlanLimit) {
        exhausted = true;
        status = 429;
        try {
          await guard?.pause();
        } catch {
          console.error(
            "Unable to save shared allowance pause. Close your other GPT sessions.",
          );
        }
      }
      if (status === 502 && !detail) detail = routeProblem(error, reading);
      remember(status);
      if (!res.destroyed && res.headersSent)
        res.end(
          send("error", {
            error: {
              type: "api_error",
              message: exhausted
                ? pauseMessage
                : (detail ?? "Incomplete GPT response") +
                  ". No tools released.",
            },
          }),
        );
      else if (!res.destroyed) fail(status);
    } finally {
      if (active) running.delete(active);
    }
  });
  let blocked = 0;
  // Refuse tunnels from proxy-aware children. This cannot police direct sockets.
  server.on("connect", (_req, socket) => {
    blocked++;
    socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
  });
  return {
    url: await listen(server),
    blocked: () => blocked,
    key,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}
