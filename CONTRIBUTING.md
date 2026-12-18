# Contributing to Dual Harness

Use a fresh branch for each fix. Run these checks on Windows from the repository root with Node.js 24.14 or later.

```powershell
node --test *.test.mts
node launch.mts verify
```

The unit tests use synthetic data. The second command requires Claude Code and runs a local routing probe. Live inference is optional and consumes account usage.

| File | Responsibility |
| --- | --- |
| `launch.mts` | Command parsing, environment isolation and CLI startup |
| `adapter.mts` | Message translation, loopback requests and stream validation |
| `login.mts` | OAuth, catalogue discovery and sign-out |
| `session.mts` | Protected storage, token rotation and allowance pauses |
| `verify.mts` | Synthetic routing checks |
| `status.mts` | Model and context display |

Include a failing test for the bug and the expected behaviour in your pull request. Keep provider selection explicit. Never retry a failed request on a different provider or release an incomplete tool call.

Keep account data, private workflows and personal settings outside the repository. For a bug report, share redacted errors and version numbers only. Never post a callback URL, a credential, a raw session transcript or a screenshot containing private code.
