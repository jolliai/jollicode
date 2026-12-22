# Security

## IMPORTANT

We do not accept AI generated security reports. We receive a large number of
these and we absolutely do not have the resources to review them all. If you
submit one that will be an automatic ban from the project.

## Threat Model

### Overview

Jolli Code is an AI-powered coding assistant that runs locally on your machine. It provides an agent system with access to powerful tools including shell execution, file operations, and web access.

### No Sandbox

Jolli Code does **not** sandbox the agent. The permission system exists as a UX feature to help users stay aware of what actions the agent is taking - it prompts for confirmation before executing commands, writing files, etc. However, it is not designed to provide security isolation.

If you need true isolation, run Jolli Code inside a Docker container or VM.

### Project Trust

A project can bring plugins, custom tools, local MCP servers, language servers, formatters, and templates that run shell commands. Jolli Code runs them only after the user has trusted the project, and asks again when the settings or the files they load change.

It is a vulnerability if code that a project brings runs because the project was opened, before the user trusted it. The same goes for a project that hides or misstates what it wants to run, or that stays trusted after a file covered by the decision changed.

Trust does not cover:

- What other scripts do that a trusted plugin, tool or MCP server starts, and what packages from the network contain. Later changes to them are not noticed.
- Installed packages whose files keep both their size and their modification time.
- Instructions. `AGENTS.md` and other text in a project can try to talk the agent into running a command. In a restricted project every shell command needs approval; in all others the user's permission settings apply.

### Server Mode

Server mode is opt-in only. When enabled, set `JOLLICODE_SERVER_PASSWORD` to require HTTP Basic Auth. Without this, the server runs unauthenticated (with a warning). It is the end user's responsibility to secure the server - any functionality it provides is not a vulnerability.

### Out of Scope

| Category                        | Rationale                                                               |
| ------------------------------- | ----------------------------------------------------------------------- |
| **Server access when opted-in** | If you enable server mode, API access is expected behavior              |
| **Sandbox escapes**             | The permission system is not a sandbox (see above)                      |
| **LLM provider data handling**  | Data sent to your configured LLM provider is governed by their policies |
| **MCP server behavior**         | External MCP servers you configure are outside our trust boundary       |
| **Your own config files**       | Users control their global config; a project's config needs their trust |
| **Code in a trusted project**   | Trusting a project allows it to run code with the user's permissions    |

---

# Reporting Security Issues

We appreciate your efforts to responsibly disclose your findings, and will make every effort to acknowledge your contributions.

To report a security issue, please use the GitHub Security Advisory ["Report a Vulnerability"](https://github.com/jolliai/jollicode/security/advisories/new) tab.

The team will send a response indicating the next steps in handling your report. After the initial reply to your report, the security team will keep you informed of the progress towards a fix and full announcement, and may ask for additional information or guidance.

## Escalation

If you do not receive an acknowledgement of your report within 6 business days, you may send an email to support@jolli.ai
