import test from "node:test";
import assert from "node:assert/strict";
import { safeDiagnostic } from "./login.mts";
test("redacts callback and network details", () => {
  const e = Object.assign(Error("code=CANARY&state=CANARY"), {
    cause: { code: "ENOTFOUND" },
  });
  assert.equal(
    safeDiagnostic("OAuth", e),
    "OAuth (ENOTFOUND) failed. Check access and retry.",
  );
  assert.doesNotMatch(
    safeDiagnostic("OAuth", { code: "CANARY", message: "CANARY" }),
    /CANARY/,
  );
});
test("provides a scoped grant diagnostic", () => {
  assert.match(
    safeDiagnostic("Sign-in", Error("ChatGPT plan permission required")),
    /plan permission/,
  );
});
