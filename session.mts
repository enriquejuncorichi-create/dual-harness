import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";

export type Grant = {
  access_token: string;
  refresh_token: string;
  token_type: string;
  scope: string;
  expires_in: number;
  earliest_refresh_at?: string | number;
};

export type Registration = { client: string; subject: string };
type Saved = Registration & {
  grant: Grant;
  expires: number;
  renew: number;
  lifetime: number;
  generation: string;
};
type Handlers = {
  signIn: () => Promise<Registration & { grant: Grant }>;
  refresh: (registration: Registration, token: string) => Promise<Grant>;
  now?: () => number;
};

// Only the pipe carries material for Windows DPAPI. No tokens on command lines,
// in child environments, temporary plaintext files or diagnostic output.
export function protect(bytes: Buffer, operation: "Protect" | "Unprotect") {
  if (process.platform !== "win32")
    throw Error("Windows account protection required");
  const system = process.env.SystemRoot ?? "C:\\Windows";
  const script = `$ErrorActionPreference='Stop'
    Add-Type -AssemblyName System.Security
    $data=[Convert]::FromBase64String([Console]::In.ReadToEnd())
    $result=[Security.Cryptography.ProtectedData]::${operation}($data,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)
    [Console]::Out.Write([Convert]::ToBase64String($result))`;
  const result = spawnSync(
    join(system, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoLogo", "-NonInteractive", "-NoProfile", "-Command", script],
    {
      cwd: system,
      input: bytes.toString("base64"),
      encoding: "utf8",
      windowsHide: true,
      timeout: 15000,
      env: {
        SystemRoot: system,
        windir: system,
        USERPROFILE: process.env.USERPROFILE,
      },
    },
  );
  if (result.status !== 0 || !result.stdout?.trim())
    throw Error("Windows account protection failed");
  return Buffer.from(result.stdout.trim(), "base64");
}

// Hold a cross-process writer lock even while waiting for the OAuth callback.
// SQLite releases it if the owner dies. It never receives token data.
export async function exclusive<T>(home: string, task: () => Promise<T>) {
  mkdirSync(home, { recursive: true });
  const { DatabaseSync } = await import("node:sqlite");
  const lock = new DatabaseSync(join(home, "renewal-lock.sqlite"));
  const until = Date.now() + 230000;
  try {
    for (;;) {
      try {
        lock.exec("BEGIN IMMEDIATE");
        break;
      } catch (e) {
        if ((e as { errcode?: number }).errcode !== 5 || Date.now() > until)
          throw e;
        await pause(120 + Math.random() * 130);
      }
    }
    return await task();
  } finally {
    lock.close();
  }
}

// Shared by the user’s GPT terminals. Never stores account or request data.
export function allowance(home: string) {
  const file = join(home, "allowance.json");
  function read() {
    try {
      const state = JSON.parse(readFileSync(file, "utf8"));
      if (typeof state.paused !== "boolean" || typeof state.id !== "string")
        throw Error("Invalid pause state");
      return state as { paused: boolean; id: string };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT")
        return { paused: false, id: "initial" };
      throw e;
    }
  }
  function write(paused: boolean) {
    const id = randomUUID(),
      tmp = file + "." + id;
    writeFileSync(tmp, JSON.stringify({ paused, id }), {
      flag: "wx",
      flush: true,
    });
    renameSync(tmp, file);
  }
  return {
    read,
    pause: () => exclusive(home, async () => write(true)),
    resume: (id: string) =>
      exclusive(home, async () => {
        const state = read();
        if (!state.paused || state.id !== id)
          throw Error("Pause state changed");
        write(false);
      }),
    bind() {
      const start = read();
      return () => {
        const current = read();
        return start.paused || current.paused || start.id !== current.id;
      };
    },
  };
}
export function checkGrant(
  grant: Pick<Grant, "access_token" | "token_type" | "scope">,
) {
  const scopes = (grant.scope ?? "").split(" ");
  if (
    grant.token_type?.toLowerCase() !== "bearer" ||
    !scopes.includes("chatgpt.tokens.use.direct") ||
    !scopes.includes("resource.invoke") ||
    !grant.access_token ||
    grant.access_token.startsWith("sk-")
  )
    throw Error("ChatGPT plan permission required");
}

function pack(
  account: Registration,
  grant: Grant,
  now: number,
  generation = randomUUID() as string,
): Saved {
  checkGrant(grant);
  if (
    !grant.refresh_token ||
    !Number.isFinite(grant.expires_in) ||
    grant.expires_in <= 0
  )
    throw Error("Renewable grant required");
  const expires = now + grant.expires_in * 1000;
  const limit = grant.earliest_refresh_at;
  const earliest =
    limit == null
      ? 0
      : Number.isFinite(Number(limit))
        ? Number(limit) * (Number(limit) < 1e12 ? 1000 : 1)
        : Date.parse(String(limit));
  if (!Number.isFinite(earliest)) throw Error("Invalid renewal time");
  return {
    client: account.client,
    subject: account.subject,
    generation,
    expires,
    renew: Math.max(earliest, expires - 120000),
    lifetime: now + 30 * 86400000,
    grant: {
      access_token: grant.access_token,
      refresh_token: grant.refresh_token,
      expires_in: grant.expires_in,
      scope: grant.scope,
      token_type: grant.token_type,
    },
  };
}

export function sessionStore(home: string, handlers: Handlers) {
  const file = join(home, "session.dpapi");
  const now = handlers.now ?? Date.now;
  let memory: Saved | undefined;
  let last: Buffer | undefined;
  const load = (): Saved | undefined => {
    if (!existsSync(file)) return;
    const cipher = readFileSync(file);
    if (last?.equals(cipher)) return memory;
    if (cipher.toString("ascii", 0, 1) === "!") return;
    const saved: Saved = JSON.parse(
      protect(cipher, "Unprotect").toString("utf8"),
    );
    const registration: Registration = JSON.parse(
      readFileSync(join(home, "registration.json"), "utf8"),
    );
    if (
      saved.client !== registration.client ||
      saved.subject !== registration.subject
    )
      throw Error("Wrong ChatGPT account");
    checkGrant(saved.grant);
    last = cipher;
    memory = saved;
    return saved;
  };
  const write = (saved: Saved | undefined) => {
    const bytes = saved
      ? protect(Buffer.from(JSON.stringify(saved)), "Protect")
      : Buffer.from("!reauthorise");
    const temp = file + "." + randomUUID();
    writeFileSync(temp, bytes, { flag: "wx", flush: true });
    renameSync(temp, file);
    last = bytes;
    memory = saved;
  };
  const get = async (
    allowBrowser: boolean,
    generation?: string,
  ): Promise<Saved> => {
    const current = load();
    if (
      current &&
      (!generation || generation === current.generation) &&
      now() < current.renew &&
      now() < current.expires
    )
      return current;
    return exclusive(home, async () => {
      const s = load();
      if (generation && s?.generation !== generation)
        throw Error("Session ended");
      if (s && now() < s.lifetime) {
        if (now() < s.renew) {
          if (now() >= s.expires) throw Error("Renewal unavailable");
          return s;
        }
        // A lost response may already have rotated this grant. Never submit it twice.
        write(undefined);
        const replacement = await handlers.refresh(
          { client: s.client, subject: s.subject },
          s.grant.refresh_token,
        );
        if (replacement.refresh_token === s.grant.refresh_token)
          throw Error("Refresh token did not rotate");
        const next = pack(s, replacement, now(), s.generation);
        write(next);
        return next;
      }
      if (!allowBrowser)
        throw Error(
          "Run node login.mts --models-only to sign in to Dual Harness OSS",
        );
      const account = await handlers.signIn();
      const fresh = pack(account, account.grant, now());
      write(fresh);
      return fresh;
    });
  };
  return {
    async open(allowBrowser = true) {
      const s = await get(allowBrowser);
      return async () => (await get(false, s.generation)).grant.access_token;
    },
    async signOut(revoke: (client: string, refresh: string) => Promise<void>) {
      await exclusive(home, async () => {
        const s = load();
        if (!s) return;
        write(undefined);
        await revoke(s.client, s.grant.refresh_token);
      });
    },
  };
}
