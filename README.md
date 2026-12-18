# Use your ChatGPT subscription in Claude Code

**Run GPT in Claude Code using the included quota on your eligible ChatGPT Plus or Pro plan.** Dual Harness is an open-source launcher that lets you sign in with ChatGPT and keep Claude Code’s terminal, tools and agent loop. You don’t need an OpenAI API key or the Codex CLI.

[**Get started ↓**](#quick-start)　·　[Which quota do I use?](#which-quota-do-i-use)　·　[Screenshots](#inside-claude-code)　·　[How it works](#how-routing-works)　·　[Herdr workers](#herdr-workers)

<picture>
  <source media="(max-width: 600px)" srcset="assets/dual-harness-mobile.svg">
  <img src="assets/dual-harness.svg" width="100%" alt="Dual Harness in Claude Code. Run dual-gpt to use ChatGPT plan quota or dual-claude to use Claude plan quota.">
</picture>

**Reached your Claude limit while you still have ChatGPT quota?** Open a new terminal in the same project and run `dual-gpt`. GPT can work on the same files. Your Claude conversation stays separate, so give GPT a short handover. You decide when to switch back.

## Which quota do I use?

| After setup, run | Claude Code runs with | Usage counts towards |
| --- | --- | --- |
| [`dual-gpt`](#start-claude-code-with-chatgpt) | A GPT model from your account | Your eligible ChatGPT plan |
| [`dual-claude`](#start-claude-code-with-claude) | Claude via its native connection | Your Claude Pro or Max plan |

Use either command on its own or run both in separate terminals. **No automatic fallback.** If one provider refuses a request, Dual Harness never retries it with the other.

> [!IMPORTANT]
> **Want to use included quota only?** In ChatGPT Settings → Usage, check the allowance for Dual Harness OSS and turn off credit use for the app. For Claude, turn off extra usage. Dual Harness cannot enforce a spending cap. [Privacy and billing](#privacy-and-billing) · [OpenAI’s guide to Sign in with ChatGPT](https://developers.openai.com/cookbook/articles/sign-in-with-chatgpt)

## Inside Claude Code

These screenshots show the real Claude Code interface in an isolated demo with a sample model list and a simulated reply. Available models depend on your ChatGPT account.

**Choose GPT with `/model`**. Switch between available GPT models without leaving your session.

![Claude Code model picker showing three example GPT models labelled ChatGPT plan](assets/claude-code-gpt-models.png)

**See which model is answering**. The status line shows the provider, model and context usage. Check your provider dashboard for remaining subscription quota.

![A fictional weather app conversation in Claude Code with ChatGPT plan and the selected GPT model on the status line](assets/claude-code-gpt-reply.png)

Claude Code can display “Auto mode on” even though Anthropic’s server-side review is unavailable through the GPT bridge. [Check permissions and billing](#privacy-and-billing).

## Quick start

Experimental · Windows, Linux, WSL and macOS · [MIT licence](LICENSE) · [Contribute](CONTRIBUTING.md)

Install the launcher once, sign in from the cloned folder, then run the command you want in your own project. [Jump to ChatGPT sign-in](#start-claude-code-with-chatgpt) if you’ve already installed it.

**Windows** — Use PowerShell, Git for Windows, [Bun](https://bun.sh/) (tested with 1.4.2) and [Claude Code](https://code.claude.com/docs/en/setup) installed at `%USERPROFILE%\.local\bin\claude.exe`. Node.js 24.14 or newer also works. There are no package dependencies to install.

```powershell
git clone https://github.com/enriquejuncorichi-create/dual-harness.git
cd dual-harness
bun launch.mts verify
$env:Path = "$PWD\bin;$env:Path"
```

The check runs Claude Code against a local synthetic response. It doesn't send a model prompt to a provider. The PATH change lasts for this PowerShell window. To keep the commands, add the clone's `bin` directory to your **user PATH**.

**Linux, WSL and macOS** — Install Claude Code at `~/.local/bin/claude` and install Bun or Node.js 24.14+ in the same environment. Use a native Linux home directory in WSL. Sign-in needs a browser helper and a working localhost callback. Linux uses wslview, Windows browser integration under WSL, or xdg-open. macOS uses open.

```sh
git clone https://github.com/enriquejuncorichi-create/dual-harness.git
cd dual-harness
export PATH="$PWD/bin:$PATH"
dual-doctor
bun launch.mts verify
```

Both commands prefer Bun on PATH. If Bun is absent they use Node.js. If Bun starts and the command fails, the launcher stops without repeating the request. For a Node-only setup, replace `bun` with `node` in the commands on this page.

### Review repository guards

Run `dual-doctor --project` from your checkout. Both launchers check the Git root's `.claude/settings.json` before starting. Outside Git they check the current directory.

1. Review the reported file and the scripts its commands invoke. Check that the required commands and dependencies are available.
2. If you trust the selected guards, run the printed `dual-doctor --approve-project <digest>` command in that checkout. Project approval is separate from optional user imports.
3. Start `dual-gpt` or `dual-claude`. Both load approved command hooks and merge project ask and deny rules with user restrictions. Sessions with command hooks start at the checkout root so relative commands resolve consistently.

Missing approval, changed or removed guards, unsupported hooks and a conflicting user `disableAllHooks` setting stop launch. Every linked worktree needs its own review, including Herdr workers. The digest covers the checkout path and selected settings. It cannot detect changes to external scripts or binaries. Recheck those dependencies when switching branches. Hooks run as your user and can make network requests.

The launcher excludes project environment variables, model overrides, permission grants, plugins and `settings.local.json`. If your repository requires any excluded controls, use its normal protected setup. Synthetic routing checks run separately without importing project commands.

### Start Claude Code with ChatGPT

From the cloned folder, check the models available to your account.

```powershell
bun login.mts --models-only
```

Review the browser consent for **Dual Harness OSS**. Check the app's usage settings, then open a trusted project and run `dual-gpt`. Pick a model by number. Use `/model` to switch GPT models within the session.

### Start Claude Code with Claude

If you need to sign in, run `bun launch.mts login` in the cloned folder. Open your project and run `dual-claude`. The launcher checks for a first-party Claude Pro or Max session.

## Herdr workers

**Ask Claude to delegate to GPT, or let GPT coordinate a Claude worker.** Each assignment opens in a separate Herdr terminal with its own Claude Code conversation and Git worktree. You can follow progress in Herdr while the coordinator checks the result.

1. Install Herdr with `hc` and Git on PATH. Check `hc --version` from a Herdr terminal. The integration was tested with `hc 0.1.23`.
2. Sign in to each provider you plan to use. For GPT, run `bun login.mts --models-only` from the clone to find the exact model ID. Workers require a saved login.
3. From a trusted Git checkout inside Herdr, start **one** coordinator. The `--herdr` flag loads the [two bundled skills](herdr/skills) for that session. No global skill installation or template changes are required.

| Coordinator | Start in Herdr | Example request inside Claude Code |
| --- | --- | --- |
| Claude | `dual-claude --herdr` | `/dual-herdr:delegate-worker gpt-6.3-astra Add regression tests for the CSV parser. Own only parser.test.ts.` |
| GPT | `dual-gpt --herdr` | `/dual-herdr:delegate-worker claude Review the parser for edge cases. Read only. Report findings with line numbers.` |

Use a GPT ID listed for **your** account in place of the example. You can also ask in plain language and name the provider explicitly. The coordinator handles Git and Herdr commands. A checkout with project guards requires separate human review before the worker can start. A worker never switches providers automatically.

- [Delegate worker](herdr/skills/delegate-worker/SKILL.md) prepares a separate branch and clean linked checkout. The [dispatch helper](herdr.mts) checks the repository, starts a named child and verifies its parent, directory and provider label.
- [Collect worker](herdr/skills/collect-worker/SKILL.md) checks progress, reads the result and verifies changes. To revisit a worker, use `/dual-herdr:collect-worker t7` with the ID returned by your coordinator.

A terminal ID confirms startup only. Trust prompts, missing credentials and repository setup can block a worker. The coordinator should report the blocker and leave permissions unchanged. Keep secrets out of briefs because terminal arguments and history may be visible. Each worker starts from committed files and follows the public launcher's settings restrictions. Check [required safeguards](#bring-your-own-claude-code-configuration) before delegating. The skill leaves merging and cleanup to you unless you authorise them.

### Remote Control

Run `dual-claude --remote-control` to request a connection to Claude on your phone or the web. Confirm the connection in Claude Code. This opts into Anthropic's remote session infrastructure and feature checks for that session. Other Claude launches keep nonessential traffic disabled. [Anthropic excludes custom gateways](https://code.claude.com/docs/en/remote-control#requirements), so GPT sessions reject this flag. Use a trusted remote terminal for GPT and keep the bridge bound to localhost.

### Bring your own Claude Code configuration

Run `dual-doctor` before working in a repository that relies on safeguards. The report runs locally without invoking hooks, starting servers or sending a prompt. It shows compatible entries and exclusions. Compare the report with your original files. If a required guard is missing, use your normal protected setup.

| User source | Optional GPT import |
| --- | --- |
| `~/.claude/settings.json` | Supported command hooks. A mixed or unsupported group excludes its entire event. |
| `~/.claude.json` | Local stdio MCP servers using absolute executable paths without environment overrides. |
| `~/.claude/skills/<name>/SKILL.md` | Single-file Markdown skills under the `dual-local` namespace. |
| `~/.claude/agents/<name>.md` | Read-only agents inheriting the active model with Read, Glob and Grep. |

Markdown requires a simple front matter block with only `name` then `description`, each on one line. Existing plugins, linked files and remote connectors stay excluded. [Project guards](#review-repository-guards) have their own review. No personal configuration ships with the launcher.

**Imports are off by default.** Review the commands, arguments, files and programs they invoke. Only enable code you trust with your user account, session environment and network. Shell commands can run other models, incur costs or disclose data. The filters cannot sandbox arbitrary code. The approval covers imported configuration text and Markdown. It cannot detect changes inside external scripts or executables.

Run the `dual-doctor --approve` command printed by the report to enable the reviewed set for future GPT sessions. A changed import digest blocks startup until reviewed again. `dual-doctor --off` disables imports for future launches. Each terminal uses its own temporary configuration. A forced termination can leave temporary files behind.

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
3. **A new terminal** creates a new session. The [session store](session.mts) coordinates ChatGPT token renewal across processes on the same OS account.

The GPT profile has its own history, a model and context status line, and read-only model agents generated from your catalogue. The repository contains no personal skill library, automation hooks, organisation connectors or preconfigured account.

### Performance

The bridge sorts tools by name to stabilise repeated prompt prefixes and reports cached input tokens when supplied. Cache hits and savings depend on the provider. The stream reader skips previously scanned fragments, previews text and waits for a validated completion before releasing tool calls.

## Privacy and billing

- **Eligible plans only.** [OpenAI's Sign in with ChatGPT guide](https://developers.openai.com/cookbook/articles/sign-in-with-chatgpt) explains app permissions, included usage and credits. Disable paid extras in your provider settings if you want subscription usage only. The launcher cannot enforce a zero-spend policy.
- **Local bridge, remote inference.** Prompts, supplied files and tool results can reach the selected provider. Windows DPAPI protects the saved ChatGPT grant for the current Windows user. Linux and WSL use AES-256-GCM and store the session key in Secret Service when `/usr/bin/secret-tool` is installed. Unlock the keyring before login or renewal. An unavailable keyring stops the operation. New profiles without the helper and macOS use an owner-only key file beside the encrypted session. Anyone who copies both files can recover that grant. Existing file-backed grants move to a fresh keyring key on the next successful renewal or sign-in. The previous key file is left untouched. Keep `~/.dual-harness-oss` out of sync folders and shared backups. Claude uses your existing Claude profile.
- **Check your safeguards.** Both commands use user settings plus [reviewed project guards](#review-repository-guards). GPT mode uses strict MCP configuration and imports a limited set of display preferences and ask/deny rules. Run `dual-doctor` to review optional imports. Use ordinary Claude Code for projects that depend on those controls.
- **Permissions still matter.** GPT launches warn that Anthropic’s Auto Mode safety check is unavailable through the bridge and actions may require manual approval. The public launcher doesn't enable permission bypass. Managed settings, shell commands and other tools can make their own network requests.

## Troubleshooting

### Can I use GPT in Claude Code without buying API credits?

Yes, if your ChatGPT account offers included usage for this connection. Sign in with ChatGPT and check the allowance available to Dual Harness OSS. A subscription alone doesn’t guarantee access to every model. Check [billing settings](#privacy-and-billing) before you start.

### Does this run Codex inside Claude Code?

No. Claude Code runs the agent loop and handles tool permissions. A local bridge translates requests for GPT. You can use `/model` to choose another available GPT model. To switch providers, open a separate session.

### Can I keep my hooks, skills and MCP servers?

Both commands load [reviewed project guards](#review-repository-guards). GPT mode uses a separate profile. Run `dual-doctor` to see which personal settings and tools you can import. Anthropic’s Auto Mode check is unavailable through the GPT bridge, so some actions need manual approval.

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

Windows · Linux · WSL · macOS · [Source and tests](CONTRIBUTING.md) · [Report a problem](https://github.com/enriquejuncorichi-create/dual-harness/issues)

Dual Harness is an independent project. Anthropic and OpenAI do not sponsor or endorse it.
