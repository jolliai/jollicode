# Jolli Code for VS Code

Install the Jolli CLI on the extension host first: [Jolli installation](https://jolli.ai/install).

- `Cmd+Esc` / `Ctrl+Esc` opens Jolli Code or focuses its existing terminal.
- `Cmd+Shift+Esc` / `Ctrl+Shift+Esc` opens a new terminal and attaches the current workspace file.
- `Cmd+Option+K` / `Ctrl+Alt+K` adds the current file or selected lines to the active Jolli terminal.

References appear as `@relative/path#3-5` in the prompt, preserving existing input. Empty selections attach the whole file; a selection ending at column zero excludes that final line. Paths with spaces stay one attachment. Untitled documents, files outside a workspace and absent editors do not attach anything. Each terminal runs from its initial file's workspace; later references from other roots use absolute paths.

The extension reuses the CLI's existing authenticated editor WebSocket protocol. Each terminal gets a loopback port and a random token. References wait for the CLI/editor and prompt to become ready; they never enter the shell and never submit a prompt. No `--prompt`, CALLER variable, shared global port or Desktop private service is used.

In Remote SSH or WSL, this workspace extension and the CLI run on that remote extension host. Install and authenticate there. Login, courses and permissions remain CLI responsibilities; an open terminal alone does not verify remote course access.

For local development run `bun install`, `bun run package:vsix`, and `bun run test:unit` in this directory. `dist/jollicode.vsix` is a local package, not a Marketplace publication. Extension Host tests use `bun run test:host` with an isolated profile; no publisher write access is needed. Current package versions are test metadata, not a stage 9B release decision.

[Report an issue](https://github.com/jolliai/jollicode/issues).
