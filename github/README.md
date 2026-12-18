# Jolli Code Action — stage 9A

This is the first Action implementation. It has no published Action tag or floating `latest` reference. Build the self-contained `github/dist/runner.mjs` with `bun run build` in this directory. The consuming checkout needs no workspace packages or node_modules. No `github install` or `github run` CLI compatibility command is added.

`cli_version` is a required exact version. There is no runtime latest lookup. The runner checks a version/OS/architecture cache and then PATH, validates `--version`, and otherwise installs through `https://jolli.ai/install --version VERSION --no-modify-path` on POSIX. Windows requires the pinned CLI preinstalled. Stage 9A fixtures preinstall a known CLI; they do not bypass installation with a user-facing switch. Installations use a temporary HOME and copy the verified executable into the version/host cache; the signed-in OS user’s CLI is never replaced. Only absolute PATH entries are considered; resolved executables inside the consumer checkout are rejected, including symlink targets. RUNNER_TOOL_CACHE must also be absolute. `cli_cache_key` identifies the requested version and host.

Repository identity and model identity are independent. `use_github_token: true` uses GITHUB_TOKEN; `false` requests GitHub OIDC with audience `jollicode-github-action` and exchanges it at the configured Jolli GitHub App service. The exchange path is carried forward as a candidate contract and still needs live-service acceptance. Neither token supplies model credentials.

The supported Jolli model contract is an existing authenticated self-hosted runner profile: install this CLI, enable `jolli_login` in the host configuration, sign in with `jollicode auth login` as that OS user, and verify `jollicode models` noninteractively before enabling the Action. Do not upload credential databases or use developer gateway/token overrides in a formal build. Ephemeral hosted runners have no supported Jolli enrollment contract in 9A. Live Jolli account acceptance remains pending; local provider/protocol fixtures do not prove it.

Course sessions are not supported. The Action starts ordinary sessions through `run`, and `run` refuses to open or continue a course session (`--course`, `--continue` or `--session` naming one) before anything reaches the server, because nothing on that path can tell a student's own typing from another program's. Course chats open in the `jollicode` terminal, `jollicode mini` or the desktop app.

The runner calls `run --format json --auto` (PermissionParams.auto). It does not set yolo/skip-permissions. Explicit deny and required personal confirmation remain CLI/server decisions; question forms cancel and other unanswered forms fail according to the existing noninteractive CLI contract. A zero exit without a text result or an error JSON event fails the runner. Actual tool edits and commands must also be checked in the integration fixture. The model process receives an explicit allowlist of OS, terminal, user, shell and XDG profile settings, proxy variables (including lowercase variants), approved CA certificate paths and model-catalog fetch-disable switches. Repository/OIDC/runtime tokens, arbitrary workflow secrets, Action inputs and runtime injection variables are excluded. Proxy settings can contain proxy credentials and are intentionally available to network clients. Model credentials must come from the existing signed-in profile rather than workflow environment secrets. Use `persist-credentials: false` on checkout; the runner rejects persisted HTTP credentials. Commit/status/add run without repository tokens and with hooks and fsmonitor disabled. An exact canonical checkout path is supplied as safe.directory while user/system Git configuration remains disabled. Authenticated fetch/push run in a temporary bare repository with no user/repository configuration, no credential helpers, a URL-scoped header and redirects disabled. Origin must still match the workflow repository before publication; HTTPS and same-repository git@host:path or ssh://git@host/path origins are accepted, but authenticated transport always uses the fixed HTTPS URL. The runner checks Git metadata against a snapshot before it runs Git. These checks detect changes visible at the time of verification. The Action requires a trusted runner account because other processes running as that account can still modify files concurrently.

Edits, deletions, labels, assignments, closing and PR synchronization do not start a task. Mention matching treats configured values literally and rejects incidental addresses such as foo@jollicode.com.

Issue discussions and PR inline review comments are each collected up to five pages of 100 comments. If the fifth page is full, a sixth request checks whether any comments were omitted. Context contains only titles, bodies, authors, timestamps and review paths/diff hunks; repository API metadata is omitted. The triggering review comes first, and oldest comments are dropped first to keep the serialized context valid JSON within 16,384 characters. Individual text fields are bounded with an ellipsis and whole-thread truncation is recorded in a notice. The triggering request (including any configured prompt prefix) is preserved separately; a request over 16,384 characters fails explicitly. These are character limits rather than model-specific token guarantees.

| Input/event                                | 9A behavior                                                                                                                                                                                                                                                                          |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| issue_comment, pull_request_review_comment | Accept only created comments; require a configured mention with command boundaries and actor write/maintain/admin access; react while running, include the triggering comment alongside any prompt prefix, paginated issue/PR comments and review diff, post result, remove reaction |
| issues, pull_request                       | Accept only opened/reopened activities; use input prompt or body, require actor write access, include context and post result                                                                                                                                                        |
| schedule                                   | Require an explicit prompt; authorized workflow is the trigger, no fictitious actor or issue reply                                                                                                                                                                                   |
| workflow_dispatch                          | Require an explicit prompt and actor write access; use a manual-task title                                                                                                                                                                                                           |
| issue/repository task                      | Fetch the default branch as the task base; publish both runner-created and model-created commits as a draft PR to that branch                                                                                                                                                        |
| same-repository PR                         | Fetch refs/pull/N/head into a new local branch and create a draft follow-up PR targeting the original PR base                                                                                                                                                                        |
| fork PR or bot event                       | Skip before checkout and model execution                                                                                                                                                                                                                                             |
| model, variant, agent                      | Forward model#variant and agent; variant requires model                                                                                                                                                                                                                              |
| attachments                                | Include attachment links in context as untrusted text; no authenticated automatic attachment download                                                                                                                                                                                |
| errors/cancellation                        | Fail the job, terminate the CLI, remove the reaction and temporary installer; preserve the checkout diff for inspection; no success reply/PR on failure                                                                                                                              |

For a local manual workflow, use two fixed source checkouts: the target repository and this Action at its reviewed source SHA. `working_directory` selects the target checkout relative to GITHUB_WORKSPACE (default `.`); keep the Action checkout outside that directory. Grant contents/PR/issues write for mutations and id-token write only for App OIDC. Disable persisted checkout credentials. The following template requires replacing the three uppercase placeholders with reviewed commit SHAs and a preinstalled exact CLI version; the self-hosted runner must already be authenticated for the selected model.

```yaml
on:
  workflow_dispatch:
    inputs:
      prompt:
        required: true
        type: string
permissions:
  contents: write
  pull-requests: write
  issues: write
jobs:
  jolli:
    runs-on: self-hosted
    steps:
      - uses: actions/checkout@PINNED_CHECKOUT_SHA
        with:
          path: target
          persist-credentials: false
      - uses: actions/checkout@PINNED_CHECKOUT_SHA
        with:
          repository: jolliai/jollicode
          ref: REVIEWED_JOLLI_SOURCE_SHA
          path: .jolli-action
          persist-credentials: false
      - uses: ./.jolli-action/github
        with:
          working_directory: target
          cli_version: PREINSTALLED_EXACT_CLI_VERSION
          prompt: ${{ inputs.prompt }}
        env:
          GITHUB_TOKEN: ${{ github.token }}
```

This template is documentation, not a deployed workflow. Stage 9B supplies the verified default CLI version, immutable public reference and real installation/uses-chain acceptance; it is not implemented here.

Run `bun install --frozen-lockfile`, `bun run test`, and `bun run typecheck:tsc` in this directory. GitHub writes in tests go only to the local fixture API and a temporary bare repository. Build and fixture version numbers are not release decisions.

Repository-wide scheduled and manual tasks use a `chore:` commit prefix; issue and PR tasks use `fix:`. Command failures retain a bounded stderr tail, and CLI error events retain their error details. Plain diagnostics and JSON values without an event type are ignored.

Actors without write/maintain/admin access are logged and skipped successfully before checkout. Issue/PR events with neither a description nor a configured prompt are skipped; scheduled and manual workflows still require an explicit prompt. API authentication failures remain errors.

Events from bots and pull requests whose head repository is a fork are skipped before checkout or model execution. Set `working_directory` to the checkout root containing its own `.git` directory. The runner rejects configured filters, includes and worktree configuration. After running the CLI, the runner accepts changes to local Git name and email, branch tracking, and standard submodule initialization settings. Other Git settings and local attributes must match the starting checkout. The runner checks the temporary repository configuration, its empty hooks directory, and the separate empty Git configuration and attributes files before Git operations.
