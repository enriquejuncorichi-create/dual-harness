import {
  createHash,
  randomBytes,
  randomUUID,
  createPublicKey,
  verify,
  type JsonWebKey,
} from "node:crypto";
import { createServer } from "node:http";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { listen } from "./adapter.mts";
import { checkGrant, sessionStore } from "./session.mts";
export { checkGrant };

const issuer = "https://auth.openai.com";
const resource = "https://api.openai.com/v1";
const scope =
  "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const random = () => randomBytes(32).toString("base64url");
const hash = (s: string) => createHash("sha256").update(s).digest("base64url");
export class LoginDiagnostic extends Error {}
export function safeDiagnostic(stage: string, error: unknown) {
  if (error instanceof LoginDiagnostic) return error.message;
  const e = error as NodeJS.ErrnoException | null;
  const code = e?.code ?? (e?.cause as NodeJS.ErrnoException)?.code;
  const allowed = [
    "ENOENT",
    "EACCES",
    "EPERM",
    "EADDRINUSE",
    "ENOTFOUND",
    "ETIMEDOUT",
    "ECONNRESET",
    "ECONNREFUSED",
    "EAI_AGAIN",
    "EEXIST",
  ];
  const known = [
    "ChatGPT plan permission required",
    "Renewable grant required",
    "Windows account protection failed",
    "Private session permissions required",
    "Session protection failed",
    "Linux keyring unavailable",
    "Approval expired",
    "Wrong ChatGPT account",
    "Session ended",
    "Renewal unavailable",
    "Model unavailable",
    "Provider override",
    "unexpected profile settings",
    "unexpected Claude login",
    "Refresh token did not rotate",
  ];
  if (e && known.includes(e.message))
    return (
      stage + " — " + e.message + ". Check the selected account and profile."
    );
  return (
    stage +
    (code && allowed.includes(code) ? " (" + code + ")" : "") +
    (e?.name === "TimeoutError"
      ? " timed out. Check connectivity."
      : " failed. Check access and retry.")
  );
}
function requireOk(condition: unknown, stage = "response"): asserts condition {
  if (!condition) {
    console.error("Sign-in validation stopped at", stage);
    throw new LoginDiagnostic(
      "OpenAI validation failed at " +
        stage +
        ". Retry with the registered account.",
    );
  }
}
async function read(url: string, options: RequestInit = {}) {
  const endpoint = new URL(url).pathname;
  const response = await fetch(url, {
    ...options,
    redirect: "error",
    signal: AbortSignal.timeout(30000),
  }).catch((error) => {
    throw new LoginDiagnostic(safeDiagnostic(endpoint, error));
  });
  if (!response.ok)
    throw new LoginDiagnostic(
      endpoint +
        " HTTP " +
        response.status +
        (response.status === 429
          ? ". Check plan limits."
          : ". Check app consent and renew sign-in."),
    );
  return response.json();
}
export function identity(
  jwt: string,
  keys: (JsonWebKey & { kid: string })[],
  client: string,
  nonce: string,
) {
  requireOk(typeof jwt === "string", "ID token presence");
  const parts = jwt.split(".");
  requireOk(parts.length === 3);
  const [header, payload, sig] = parts;
  const { kid, alg } = JSON.parse(Buffer.from(header, "base64url").toString());
  const key = keys.find((k) => k.kid === kid && k.kty === "RSA");
  requireOk(
    alg === "RS256" &&
      key &&
      verify(
        "RSA-SHA256",
        Buffer.from(header + "." + payload),
        createPublicKey({ key, format: "jwk" }),
        Buffer.from(sig, "base64url"),
      ),
    "ID token signature",
  );
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
  requireOk(claims.iss === issuer, "issuer");
  requireOk(
    claims.aud === client ||
      (Array.isArray(claims.aud) &&
        claims.aud.length === 1 &&
        claims.aud[0] === client),
    "audience",
  );
  requireOk(claims.nonce === nonce, "nonce");
  requireOk(
    Number.isFinite(claims.exp) &&
      claims.exp > Date.now() / 1000 &&
      typeof claims.sub === "string" &&
      claims.sub,
    "expiry or subject",
  );
  return hash(claims.sub);
}
export function browserPath() {
  if (process.platform === "win32")
    return join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32",
      "rundll32.exe",
    );
  if (process.platform === "darwin") return "/usr/bin/open";
  if (existsSync("/usr/bin/wslview")) return "/usr/bin/wslview";
  if (
    existsSync("/proc/sys/fs/binfmt_misc/WSLInterop") &&
    existsSync("/mnt/c/Windows/System32/rundll32.exe")
  )
    return "/mnt/c/Windows/System32/rundll32.exe";
  return "/usr/bin/xdg-open";
}
async function signIn(home: string) {
  const helper = browserPath();
  if (!existsSync(helper))
    throw new LoginDiagnostic(
      "Install xdg-open or wslview for browser sign-in.",
    );
  console.log(
    "Sign in with ChatGPT in your browser. The renewable session is stored locally for this user.",
  );
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const hostFile = join(home, "host.txt");
  if (!existsSync(hostFile))
    writeFileSync(hostFile, "urn:uuid:" + randomUUID(), { flag: "wx" });
  const registration = join(home, "registration.json");
  const saved = existsSync(registration)
    ? JSON.parse(readFileSync(registration, "utf8"))
    : null;
  const state = random(),
    nonce = random(),
    verifier = random();
  let accept: (p: URLSearchParams) => void;
  const callback = new Promise<URLSearchParams>((resolve) => {
    accept = resolve;
  });
  const server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    if (
      req.method !== "GET" ||
      u.pathname !== "/auth/callback" ||
      u.searchParams.get("state") !== state
    )
      return res.writeHead(400).end();
    res
      .writeHead(200, {
        "content-type": "text/plain",
        "cache-control": "no-store",
      })
      .end("Return to your terminal to check sign-in.");
    accept(u.searchParams);
  });
  const redirect_uri =
    (await listen(server).catch((error) => {
      throw new LoginDiagnostic(
        safeDiagnostic("Loopback listener on 127.0.0.1", error),
      );
    })) + "/auth/callback";
  console.log(
    "Waiting for ChatGPT browser authorisation on the local callback.",
  );
  const params = new URLSearchParams({
    client_id: saved?.client ?? "dynamic_agent_client",
    ext_agent_host_id: readFileSync(hostFile, "utf8"),
    response_type: "code",
    redirect_uri,
    scope,
    resource,
    state,
    nonce,
    code_challenge: hash(verifier),
    code_challenge_method: "S256",
  });
  if (!saved) params.set("agent_name_hint", "Dual Harness OSS");
  let timeout: NodeJS.Timeout | undefined;
  let result: URLSearchParams;
  try {
    const url = issuer + "/api/accounts/authorize?" + params;
    const browser = spawn(
      helper,
      helper.endsWith("rundll32.exe")
        ? ["url.dll,FileProtocolHandler", url]
        : [url],
      { windowsHide: true, stdio: "ignore" },
    );
    browser.unref();
    result = await Promise.race([
      callback,
      new Promise<never>((_, reject) => {
        browser.once("error", (error) =>
          reject(new LoginDiagnostic(safeDiagnostic("Browser launch", error))),
        );
        browser.once("exit", (code) => {
          if (code !== 0)
            reject(new LoginDiagnostic("Check the default HTTPS browser."));
        });
        timeout = setTimeout(
          () =>
            reject(
              new LoginDiagnostic(
                "No valid callback in 3 minutes. Complete browser consent and allow the redirect to 127.0.0.1.",
              ),
            ),
          180000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timeout);
    server.close();
    server.closeAllConnections();
  }
  const client = result.get("client_id") ?? saved?.client;
  if (result.has("error"))
    throw new LoginDiagnostic(
      result.get("error") === "access_denied"
        ? "ChatGPT plan access denied. Check plan eligibility and app consent."
        : "Browser authorisation returned an OAuth error. Retry from the registered account.",
    );
  const code = result.get("code");
  requireOk(
    !result.has("error") &&
      code &&
      client &&
      client !== "dynamic_agent_client" &&
      (!saved || saved.client === client),
    result.has("error") ? "browser consent" : "callback registration",
  );
  const grant = await read(issuer + "/api/accounts/oauth/token", {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: client,
      code,
      code_verifier: verifier,
      redirect_uri,
      resource,
    }),
  });
  console.log("OAuth exchange completed.");
  checkGrant(grant);
  const subject = identity(
    grant.id_token,
    (await read(issuer + "/.well-known/jwks.json")).keys,
    client,
    nonce,
  );
  requireOk(!saved || subject === saved.subject, "registered account match");
  // The registration remains separate from the protected OAuth session.
  if (!saved)
    writeFileSync(registration, JSON.stringify({ client, subject }), {
      flag: "wx",
    });
  return { client, subject, grant };
}

function store(home: string) {
  return sessionStore(home, {
    signIn: () => signIn(home),
    refresh: ({ client }, refresh_token) =>
      read(issuer + "/api/accounts/oauth/token", {
        method: "POST",
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: client,
          refresh_token,
          resource,
        }),
      }),
  });
}

// Claude Code reads the window once at startup. A later /model selection
// must fit the same window, including smaller models in the catalogue.
export function catalogueWindow(models: { context_window?: unknown }[]) {
  const sizes = models.map((m) => m.context_window);
  if (
    !sizes.length ||
    !sizes.every(
      (v): v is number =>
        typeof v === "number" &&
        Number.isSafeInteger(v) &&
        v >= 8192 &&
        v <= 10000000,
    )
  )
    throw new LoginDiagnostic(
      "Model context size missing or invalid. Check the ChatGPT model catalogue.",
    );
  return Math.min(...sizes);
}
async function authorise(home: string, allowBrowser = true) {
  const token = await store(home).open(allowBrowser);
  const catalog = await read(resource + "/models", {
    headers: { authorization: "Bearer " + (await token()) },
  });
  const visible = catalog.models.filter(
    (m: { visibility: string; slug: string }) =>
      m.visibility === "list" && /^gpt-[\w.-]+$/.test(m.slug),
  );
  const choices: string[] = visible.map((m: { slug: string }) => m.slug);
  if (!choices.length)
    throw new LoginDiagnostic(
      "Model discovery returned no visible GPT models. Check app permissions.",
    );
  return { choices, token, windowSize: catalogueWindow(visible) };
}

export async function login(home: string, model?: string, allowBrowser = true) {
  const { choices, token, windowSize } = await authorise(home, allowBrowser);
  if (!model && choices.length && process.stdin.isTTY) {
    choices.forEach((slug, i) => console.log(i + 1, slug));
    const terminal = createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    try {
      const selection = await terminal.question(
        "Choose a GPT model number (Enter cancels) > ",
      );
      model = choices[Number(selection.trim()) - 1];
    } finally {
      terminal.close();
    }
  }
  if (!model || !choices.includes(model)) {
    console.error("Choose a listed GPT model:", choices.join(", "));
    throw Error("Model unavailable");
  }
  return { model, token, choices, windowSize };
}

// Registration must be possible before an app has a saved usage limit.
if (import.meta.main) {
  const home = join(homedir(), ".dual-harness-oss", "openai");
  const action = process.argv[2];
  if (
    process.argv.length !== 3 ||
    !["--models-only", "--check", "--sign-out"].includes(action)
  ) {
    console.error("Usage: bun login.mts --models-only | --check | --sign-out");
    process.exitCode = 1;
  } else if (action === "--sign-out") {
    try {
      await store(home).signOut(async (client_id, token) => {
        const discovery = await read(
          issuer + "/.well-known/openid-configuration",
        );
        const endpoint = new URL(discovery.revocation_endpoint);
        requireOk(endpoint.origin === issuer, "revocation endpoint");
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const response = await fetch(endpoint, {
              method: "POST",
              redirect: "error",
              signal: AbortSignal.timeout(10000),
              body: new URLSearchParams({
                client_id,
                token,
                token_type_hint: "refresh_token",
              }),
            });
            if (response.status === 200) return;
            if (response.status < 500) break;
          } catch {
            if (attempt === 2) throw Error("Network failure");
          }
          await new Promise((resolve) =>
            setTimeout(resolve, 500 * 2 ** attempt),
          );
        }
        throw Error("Revocation failed");
      });
      console.log("Dual Harness OSS signed out.");
    } catch {
      console.error(
        "Sign-out could not be confirmed. Disconnect Dual Harness OSS in ChatGPT Settings.",
      );
      process.exitCode = 1;
    }
  } else {
    try {
      const { choices } = await authorise(home, action === "--models-only");
      console.log(
        "Plan permission granted. Available GPT models:",
        choices.join(", ") || "none",
      );
      console.log(
        "No inference requested. Verify app credit use is off in ChatGPT Settings > Usage.",
      );
    } catch (error) {
      console.error(
        safeDiagnostic("ChatGPT authorisation or model listing", error),
        "No inference requested.",
      );
      process.exitCode = 1;
    }
  }
}
