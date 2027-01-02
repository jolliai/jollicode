<p align="center">
  <a href="https://jolli.ai">
    <picture>
      <source srcset="packages/identity/jolli-logo-dark.svg" media="(prefers-color-scheme: dark)">
      <source srcset="packages/identity/jolli-logo-light.svg" media="(prefers-color-scheme: light)">
      <img src="packages/identity/jolli-logo-light.svg" alt="Jolli Code logo">
    </picture>
  </a>
</p>
<p align="center">The Jolli AI coding agent.</p>
<p align="center">
  <a href="https://www.npmjs.com/package/@jolli.ai/jollicode"><img alt="npm" src="https://img.shields.io/npm/v/@jolli.ai/jollicode?style=flat-square" /></a>
  <a href="https://github.com/jolliai/jollicode/actions/workflows/publish.yml"><img alt="Build status" src="https://img.shields.io/github/actions/workflow/status/jolliai/jollicode/publish.yml?style=flat-square&branch=dev" /></a>
</p>

<p align="center">
  <a href="README.md">English</a> |
  <a href="README.zh.md">简体中文</a> |
  <a href="README.zht.md">繁體中文</a> |
  <a href="README.ko.md">한국어</a> |
  <a href="README.de.md">Deutsch</a> |
  <a href="README.es.md">Español</a> |
  <a href="README.fr.md">Français</a> |
  <a href="README.it.md">Italiano</a> |
  <a href="README.da.md">Dansk</a> |
  <a href="README.ja.md">日本語</a> |
  <a href="README.pl.md">Polski</a> |
  <a href="README.ru.md">Русский</a> |
  <a href="README.bs.md">Bosanski</a> |
  <a href="README.ar.md">العربية</a> |
  <a href="README.no.md">Norsk</a> |
  <a href="README.br.md">Português (Brasil)</a> |
  <a href="README.th.md">ไทย</a> |
  <a href="README.tr.md">Türkçe</a> |
  <a href="README.uk.md">Українська</a> |
  <a href="README.bn.md">বাংলা</a> |
  <a href="README.gr.md">Ελληνικά</a> |
  <a href="README.vi.md">Tiếng Việt</a>
</p>

---

### Installation

```bash
npm i -g @jolli.ai/jollicode@latest # or bun/pnpm/yarn
```

For managed CLI deployments, set `JOLLICODE_MANAGED_CLI=1` in the launcher. Managed mode uses the signed-in Jolli gateway and treats discovered coursework repositories as untrusted. It disables external plugins, local tool modules, their dependency installation, local MCP subprocesses, automatic formatting, and language servers.

Discovered project configuration treats `{env:…}` and `{file:…}` as literal text. Instructions and skills discovered from the project are limited to the checkout. Managed mode ignores project permission, agent, shell, command, and MCP settings. Built-in slash commands, trusted command templates, skills, and trusted remote MCP tools remain available. The signed-in service discovers the course MCP connection. Only its MCP prompts can appear as slash commands, and embedded shell expansions are disabled in templates.

Agent shell commands require one-time approval in managed mode. External-directory access also requires one-time approval, except for application-managed directories that the active policy allows, such as retained tool output. Explicitly approved commands still run with the CLI user's operating-system permissions.

Managed file tools treat Git metadata as read-only. Internal Git status and diff use the raw file view with filters, including Git LFS, and text conversion disabled. Worktree inspection refuses repository-local Git config includes.

### Project trust

A project can bring code that Jolli Code runs for you: plugins, custom tools, local MCP servers, language servers, formatters, and commands, agents and skills that run shell commands. Before any of it runs, Jolli Code lists it and asks whether you trust the project. Only trust a project if you trust its author.

Until you do, the project is restricted. You can work in it, but none of that code runs, most of its settings are ignored, and every shell command the agent wants to run needs your approval. The terminal UI and the desktop app show **Restricted** as long as this is so. A project that brings nothing of the kind works without a question.

Trust covers the project's settings and the files they load, on this computer. Jolli Code asks again when any of them change. It does not notice changes to other scripts these start, or to packages they download.

- Terminal UI: `/trust`
- Desktop app: the **Restricted** label, or **Project trust** in the project's menu
- Command line: `jollicode trust`, and `jollicode trust --revoke` to stop trusting

Before running scripts that use project configuration, review the files and run `jollicode trust` in a local interactive terminal. Repeat this after the settings change. If you stop trusting a project, what it has already run is not undone. Managed mode does not offer project trust.

### Course sessions

Run `jollicode auth login` to sign in to Jolli. Start the terminal interface with `jollicode` or use `jollicode mini --course CS101` with your course code or ID. Type your message at the prompt. Use `jollicode mini --continue` to resume. See the [CLI guide](packages/cli/README.md) for the v2 migration from `run --course`.

If your school enables activity reporting, Jolli Code shows a notice for the account and organization before recording course activity. Reports include tool names, times and outcomes. They exclude code, command text, file contents and messages.

### Desktop App (BETA)

Jolli Code is also available as a desktop application. Download directly from the [releases page](https://github.com/jolliai/jollicode-releases/releases).

| Platform              | Download                           |
| --------------------- | ---------------------------------- |
| macOS (Apple Silicon) | `jollicode-desktop-mac-arm64.dmg`  |
| macOS (Intel)         | `jollicode-desktop-mac-x64.dmg`    |

### Agents

Jolli Code includes two built-in agents you can switch between with the `Tab` key.

- **build** - Default, full-access agent for development work
- **plan** - Read-only agent for analysis and code exploration
  - Denies file edits by default
  - Asks permission before running bash commands
  - Ideal for exploring unfamiliar codebases or planning changes

Also included is a **general** subagent for complex searches and multistep tasks.
This is used internally and can be invoked using `@general` in messages.

### Building on Jolli Code

If you are working on a project that's related to Jolli Code and is using "jollicode" as part of its name, for example "jollicode-dashboard" or "jollicode-mobile", please add a note to your README to clarify that it is not built by the Jolli Code team and is not affiliated with us in any way.

### Help and development

See the [Jolli documentation](https://docs.jolli.ai), [contributing guide](CONTRIBUTING.md) and [release notes](packages/cli/CHANGELOG.md). For help, contact [Jolli support](mailto:support@jolli.ai).

### License

Jolli Code is proprietary software. See [LICENSE](LICENSE) for the Jolli terms and [NOTICE](NOTICE) for the upstream opencode MIT license and other notices. Run `jollicode licenses` in a compiled distribution to see its dependency notices.
