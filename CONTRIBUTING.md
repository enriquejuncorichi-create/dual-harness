# Contributing to Dual Harness

Use a fresh branch for each fix. Run these checks from the repository root with Bun (tested with 1.4.2).

```powershell
bun test
bun launch.mts verify
```

Check Node.js 24.14+ compatibility with `node --test *.test.mts` and `node launch.mts verify` when changing runtime behaviour. The unit tests use synthetic data. Set `DUAL_TEST_CLI=1` to exercise the installed CLI against a local synthetic hook, skill, agent and stdio server with both accepted and refused model requests. The second command requires Claude Code and runs a local routing probe. Live inference is optional and consumes account usage.

| File | Responsibility |
| --- | --- |
| `herdr.mts`, `herdr/` | Optional Herdr dispatch, coordinator skills and worker checks |
| `compat.mts` | Local diagnostics, approval and isolated configuration |
| `launch.mts` | Command parsing, environment isolation and CLI startup |
| `adapter.mts` | Message translation, loopback requests and stream validation |
| `login.mts` | OAuth, catalogue discovery and sign-out |
| `session.mts` | Protected storage, token rotation and allowance pauses |
| `verify.mts` | Synthetic routing checks |
| `status.mts` | Model and context display |

Include a failing test for the bug and the expected behaviour in your pull request. Keep provider selection explicit. Never retry a failed request on a different provider or release an incomplete tool call.

Keep account data, private workflows and personal settings outside the repository. For a bug report, share redacted errors and version numbers only. Never post a callback URL, a credential, a raw session transcript or a screenshot containing private code.
