import { randomUUID } from "node:crypto";
import { bridge } from "./adapter.mts";

export type Probe = (
  route: { url: string; key: string },
  prompt: string,
) => Promise<{ code: number | null; output: string }>;

// Keep project context out of this test. Only the upstream sees the challenge.
export async function liveCheck(
  run: Probe,
  model: string,
  token: string,
  transport: typeof fetch = fetch,
  guard?: import("./adapter.mts").AllowanceGuard,
) {
  const marker = "Routing test " + randomUUID();
  const challenge = randomUUID();
  let attempts = 0;
  let status = 0;
  const route = await bridge(
    model,
    token,
    async (url, init) => {
      const body = JSON.parse(String(init?.body));
      if (
        url !== "https://api.openai.com/v1/responses" ||
        body.model !== model ||
        !body.input.some((item: { content?: string }) =>
          item.content?.includes(marker),
        ) ||
        ++attempts !== 1
      )
        return new Response(null, { status: 403 });
      const response = await transport(url, {
        ...init,
        body: JSON.stringify({
          model,
          store: false,
          stream: true,
          instructions:
            "Return only the exact string provided by the user, without punctuation or formatting changes.",
          input: [{ role: "user", content: challenge }],
        }),
      });
      status = response.status;
      return response;
    },
    undefined,
    guard,
  );
  try {
    const { code, output } = await run(route, marker);
    const evidence = {
      model,
      attempts,
      status,
      code,
      blockedTunnels: route.blocked(),
    };
    if (
      code !== 0 ||
      output.trim() !== challenge ||
      attempts !== 1 ||
      status !== 200 ||
      route.blocked()
    ) {
      console.error("GPT round trip failed", evidence);
      throw Error("Live check failed");
    }
    return evidence;
  } finally {
    route.close();
  }
}

// The expected random reply is never passed on the command line.
export async function verifyRoute(run: Probe) {
  for (const refuse of [false, true]) {
    const prompt = "Routing check " + randomUUID();
    const reply = randomUUID();
    let matched = 0;
    const route = await bridge("gpt-probe", "offline", async (url, init) => {
      const body = JSON.parse(String(init?.body));
      if (
        url !== "https://api.openai.com/v1/responses" ||
        body.model !== "gpt-probe" ||
        !body.input.some((item: { content?: string }) =>
          item.content?.includes(prompt),
        )
      ) {
        return new Response(null, { status: 400 });
      }
      matched++;
      if (refuse) return new Response(null, { status: 403 });
      const response = {
        status: "completed",
        usage: { input_tokens: 5, output_tokens: 12 },
        output: [
          { type: "message", content: [{ type: "output_text", text: reply }] },
        ],
      };
      return new Response(
        "data: " +
          JSON.stringify({ type: "response.completed", response }) +
          "\n\n",
      );
    });
    try {
      const { code, output } = await run(route, prompt);
      const ok = refuse
        ? code !== null && code > 0
        : code === 0 && output.trim() === reply;
      if (!ok || matched === 0 || route.blocked() !== 0) {
        console.error("Local route check failed", {
          refuse,
          matched,
          code,
          blocked: route.blocked(),
        });
        throw Error("Unverified route");
      }
    } finally {
      route.close();
    }
  }
}
