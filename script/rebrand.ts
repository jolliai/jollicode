#!/usr/bin/env bun

import { Brand } from "../packages/util/src/brand"
import path from "node:path"

const mode = process.argv[2]
if (process.argv.length !== 3 || !["--dry-run", "--write", "--check"].includes(mode)) {
  throw new Error("Usage: bun script/rebrand.ts --dry-run|--write|--check")
}

const root = path.resolve(import.meta.dirname, "..")
const command = { from: /(?<=`|Usage: )opencode (?=pair\b|service\b)/g, to: Brand.bin + " " }
const pairingCommand = { from: /\bopencode (?=pair\b|service get password\b)/g, to: Brand.bin + " " }
const pairingName = { from: /OpenCode/g, to: Brand.name }
const pairingTranslations = [{ from: /\bopencode\b/g, to: Brand.bin }, pairingName]
const localeFiles = (directory: string) =>
  Array.from(new Bun.Glob("*.ts").scanSync({ cwd: path.join(root, directory) }))
    .sort()
    .map((file) => `${directory}/${file}`)
const rules = [
  {
    file: "packages/app/index.html",
    replacements: [{ from: />OpenCode<\/title>/g, to: `>${Brand.name}</title>` }],
  },
  { file: "packages/cli/src/index.ts", replacements: [] },
  { file: "packages/cli/src/commands/commands.ts", replacements: [] },
  { file: "packages/cli/src/commands/handlers/default.ts", replacements: [], clientSdk: true },
  { file: "packages/cli/src/services/server-connection.ts", replacements: [], clientSdk: true },
  {
    file: "packages/cli/src/services/service-config.ts",
    scope: /^(?![ \t]*\/\/).+$/gm,
    replacements: [command, { from: /spawn opencode\./g, to: `spawn ${Brand.bin}.` }],
  },
  {
    file: "packages/cli/src/commands/handlers/pair.ts",
    replacements: [command, { from: /OpenCode server/g, to: `${Brand.name} server` }],
    exceptions: [{ pattern: /\bOpenCode\b/g, count: 4, reason: "Client API import and references" }],
  },
  {
    file: "packages/server/src/process.ts",
    replacements: [command, { from: /\x60opencode serve\x60/g, to: `\x60${Brand.bin} serve\x60` }],
  },
  {
    file: "packages/server/src/handlers/server.ts",
    replacements: [pairingCommand],
    exceptions: [],
  },
  {
    file: "packages/app/src/servers/connect/screen.tsx",
    replacements: [pairingCommand, pairingName],
    exceptions: [],
  },
  {
    file: "packages/tui/src/feature-plugins/system/storybook/highlights.tsx",
    scope: /^.*pair --remote.*$/gm,
    replacements: [pairingCommand],
    exceptions: [],
  },
  // JOLLI: TUI text a student reads; the wording comes from Brand, so these only guard against upstream syncs.
  ...[
    "packages/tui/src/attention.ts",
    "packages/tui/src/util/presentation.ts",
    "packages/tui/src/util/error-details.ts",
    "packages/tui/src/component/dialog-update.tsx",
    "packages/tui/src/mini/footer.permission.tsx",
    "packages/tui/src/routes/session/permission.tsx",
    "packages/tui/src/mini/footer.prompt.tsx",
    "packages/tui/src/component/terminal-pane.tsx",
  ].map((file) => ({ file, replacements: [], exceptions: [] })),
  {
    file: "packages/tui/src/mini/runtime.lifecycle.ts",
    replacements: [],
    exceptions: [],
    forbidden: [/\bOC \| /],
  },
  {
    file: "packages/tui/src/app.tsx",
    scope: /^.*setTerminalTitle.*$/gm,
    replacements: [],
    exceptions: [],
    forbidden: [/\bOC \| /],
  },
  {
    file: "packages/tui/src/config/index.tsx",
    replacements: [],
    exceptions: [{ pattern: /"opencode\.default"/g, count: 1, reason: "Attention sound pack ID" }],
  },
  {
    file: "packages/tui/src/feature-plugins/system/stats.tsx",
    replacements: [],
    exceptions: [{ pattern: /"opencode\.stats"/g, count: 1, reason: "Builtin plugin ID" }],
  },
  {
    file: "packages/tui/src/feature-plugins/sidebar/footer.tsx",
    replacements: [],
    exceptions: [{ pattern: /"opencode\.sidebar\.footer"/g, count: 1, reason: "Builtin plugin ID" }],
  },
  {
    file: "packages/tui/src/component/error-component.tsx",
    replacements: [],
    exceptions: [{ pattern: /theme\/assets\/opencode\.json/g, count: 1, reason: "Theme asset path in a comment" }],
  },
  ...localeFiles("packages/app/src/runtime/i18n").map((file) => ({
    file,
    scope: /["']server\.connect\.[^"']+["']\s*:\s*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)/g,
    replacements: pairingTranslations,
    exceptions: [],
  })),
  ...localeFiles("packages/gui-plugins/src/pairing/i18n").map((file) => ({
    file,
    replacements: pairingTranslations,
    exceptions: [],
  })),
]

let failed = false
for (const rule of rules) {
  const file = Bun.file(path.join(root, rule.file))
  const before = await file.text()
  let after = before
  for (const replacement of rule.replacements) {
    let count = 0
    const replace = (source: string) =>
      source.replace(replacement.from, () => {
        count++
        return replacement.to
      })
    after = rule.scope ? after.replace(rule.scope, replace) : replace(after)
    if (count > 0) console.log(`${rule.file} ${replacement.from} × ${count}`)
  }

  let remaining = after
  if (rule.clientSdk) {
    remaining = remaining
      .replace(/^import\s+(?:type\s+)?\{[^}]*\}\s+from\s+["']@opencode\/client\/promise["']/gm, (value) =>
        value.replace(/\bOpenCode\b/g, ""),
      )
      .replace(/\bOpenCode\.make\b/g, "")
  }

  // Workspace import specifiers and service identifiers belong to the v2 integration surface.
  remaining = remaining.replace(/@opencode\/[\w./-]+/g, "")
  for (const exception of rule.exceptions ?? []) {
    const count = [...remaining.matchAll(exception.pattern)].length
    if (count !== exception.count) {
      console.error(`${rule.file} expected ${exception.count} matches for ${exception.reason}, found ${count}`)
      failed = true
    }
    remaining = remaining.replace(exception.pattern, "")
  }
  const regions = rule.scope ? remaining.matchAll(rule.scope) : [{ 0: remaining, index: 0 }]
  for (const region of regions) {
    const firstLine = remaining.slice(0, region.index).split("\n").length
    for (const [index, line] of region[0].split("\n").entries()) {
      const forbidden = "forbidden" in rule ? (rule.forbidden ?? []) : []
      if (!/\b(?:OpenCode|opencode)\b/.test(line) && !forbidden.some((pattern) => pattern.test(line))) continue
      console.error(`${rule.file}:${firstLine + index} unexpected OpenCode reference`)
      failed = true
    }
  }
  if (mode === "--write" && after !== before) await file.write(after)
  if (mode === "--check" && after !== before) failed = true
}

if (failed) process.exitCode = 1
