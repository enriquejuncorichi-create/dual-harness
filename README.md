![Dual Harness animated routing diagram. The dual-gpt and dual-claude commands light up separate paths from Claude Code to ChatGPT and Claude.](assets/dual-harness.svg)

# Dual Harness · Use ChatGPT and Claude in Claude Code

**Keep the Claude Code terminal you know. Choose the model provider when you open it.** Dual Harness is an open-source Windows launcher for developers with an eligible ChatGPT plan, a Claude subscription, or both.

[Quick start](#quick-start) · [How routing works](#how-routing-works) · [Privacy and billing](#privacy-and-billing) · [Contribute](CONTRIBUTING.md) · [MIT licence](LICENSE)

| In your project | What opens | Sign-in |
| --- | --- | --- |
| `dual-gpt` | Claude Code with a GPT model you select | Sign in with ChatGPT |
| `dual-claude` | Claude Code with Claude | Claude Pro or Max |

Run them side by side. Each terminal keeps its own conversation. A failed request stops on the selected route. There is **no automatic provider fallback**.

> [!NOTE]
> Experimental, independent software for Windows. No API key or Codex CLI is required. Provider eligibility and usage limits apply. Review the [billing and privacy notes](#privacy-and-billing) before your first prompt.

## Quick start

Use PowerShell, Git for Windows, [Bun](https://bun.sh/) (tested with 1.4.2) and [Claude Code](https://code.claude.com/docs/en/setup) installed at `%USERPROFILE%\.local\bin\claude.exe`. Node.js 24.14 or newer also works. There are no package dependencies to install.

```powershell
git clone https://github.com/enriquejuncorichi-create/dual-harness.git
cd dual-harness
bun launch.mts verify
$env:Path = "$PWD\bin;$env:Path"
```

The check runs Claude Code against a local synthetic response. It doesn't send a model prompt to a provider. The PATH change lasts for this PowerShell window. To keep the commands, add the clone's `bin` directory to your **user PATH**.

Both commands prefer Bun on PATH. If Bun is absent they use Node.js. If Bun starts and the command fails, the launcher stops without repeating the request. For a Node-only setup, replace `bun` with `node` in the commands on this page.

### Start Claude Code with ChatGPT

From the cloned folder, check the models available to your account.

```powershell
bun login.mts --models-only
```

Review the browser consent for **Dual Harness OSS**. Check the app's usage settings, then open a trusted project and run `dual-gpt`. Pick a model by number. Use `/model` to switch GPT models within the session.

### Start Claude Code with Claude

If you need to sign in, run `bun launch.mts login` in the cloned folder. Open your project and run `dual-claude`. The launcher checks for a first-party Claude Pro or Max session.

## Everyday commands

| Goal | Command |
| --- | --- |
| Pick a specific GPT model | `dual-gpt <model-id>` using an ID from your catalogue |
| Reopen a GPT conversation | `dual-gpt --resume` |
| Continue the latest Claude conversation | `dual-claude --continue` |
| Check the saved ChatGPT connection | `bun login.mts --check` |
| Sign out of ChatGPT after closing active windows | `bun login.mts --sign-out` |

Both launchers support `--resume` and `--continue`. Run the Bun commands from the clone. To update, close your sessions and run `git pull --ff-only` there.

## How routing works

**Claude Code owns the agent loop.** It displays the conversation, requests tools, handles permissions and returns tool results to the model. Dual Harness changes how the model is reached.

1. **GPT mode** starts a listener on a random loopback port with a per-session credential. The [adapter](adapter.mts) translates Claude Code messages into OpenAI Responses requests and streams text back. Tool calls are held until the response completes.
2. **Claude mode** uses Claude Code's first-party connection. The GPT bridge stays out of that session.
3. **A new terminal** creates a new session. The [session store](session.mts) coordinates ChatGPT token renewal across processes on the same Windows account.

The GPT profile has its own history, a model and context status line, and read-only model agents generated from your catalogue. The repository contains no personal skill library, automation hooks, organisation connectors or preconfigured account.

## Privacy and billing

- **Eligible plans only.** [OpenAI's Sign in with ChatGPT guide](https://developers.openai.com/cookbook/articles/sign-in-with-chatgpt) explains app permissions, included usage and credits. Disable paid extras in your provider settings if you want subscription usage only. The launcher cannot enforce a zero-spend policy.
- **Local bridge, remote inference.** Prompts, supplied files and tool results can reach the selected provider. Windows DPAPI protects the saved ChatGPT grant for the current Windows user. Keep `%USERPROFILE%\.dual-harness-oss` private. Claude uses your existing Claude profile.
- **Check your safeguards.** Both commands select user settings only. Project and local settings hooks are excluded. GPT mode uses strict MCP configuration and imports a limited set of display preferences and ask/deny rules. It doesn't import your Claude plugins or user hooks. Use ordinary Claude Code for projects that depend on those controls.
- **Permissions still matter.** Auto Mode's server-side review can be unavailable over a GPT gateway. The public launcher doesn't enable permission bypass. Managed settings, shell commands and other tools can make their own network requests.

## Troubleshooting

<details>
<summary>Why does Claude Code show an API billing label in GPT mode?</summary>

Claude Code sees a custom gateway. The status line identifies the selected GPT model. Confirm actual usage in your provider dashboard. A terminal label alone cannot verify billing.
</details>

<details>
<summary>How can I test the live GPT route?</summary>

From the cloned folder, run `bun launch.mts live`. It asks you to choose a model and sends a short synthetic challenge. This uses your account allowance. Local verification and live inference are separate checks.
</details>

<details>
<summary>What if a session stops?</summary>

Run `bun launch.mts verify` and `bun login.mts --check`. Check the account allowance before retrying. A failed request is suppressed for 60 seconds to avoid duplicate inference. Check the last tool action before resuming.
</details>

---

Built for Windows · [Source and tests](CONTRIBUTING.md) · [Report a problem](https://github.com/enriquejuncorichi-create/dual-harness/issues)

Dual Harness is an independent project. Anthropic and OpenAI do not sponsor or endorse it.
