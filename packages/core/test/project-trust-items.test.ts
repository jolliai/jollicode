import { describe, expect, test } from "bun:test"
import path from "path"
import type { ProjectTrustContent } from "@opencode/core/project/trust-content"
import { ProjectTrustItems } from "@opencode/core/project/trust-items"
import { ProjectTrustText } from "@opencode/util/project-trust-text"

const root = path.resolve("/project")

function role(file: string): ProjectTrustContent.Role {
  const name = path.posix.basename(file)
  if (/^jollicode\.jsonc?$/.test(name)) return "config"
  if (/^tui\.jsonc?$/.test(name)) return "tui"
  if (file.startsWith(".jollicode/")) return "directory"
  return "skill"
}

function items(files: Record<string, string>, directory = root): ProjectTrustItems.Item[] {
  return [
    ...ProjectTrustItems.list(
      {
        directories: [path.join(root, ".jollicode")],
        files: Object.entries(files).map(([relative, text]) => ({
          path: path.join(root, relative),
          relative,
          role: role(relative),
          text,
        })),
        base: root,
        entries: new Map(),
        fingerprint: "",
      },
      { directory, worktree: root },
    ),
  ]
}

function config(value: unknown, directory?: string) {
  return items({ "jollicode.json": JSON.stringify(value) }, directory)
}

const settings = (...details: string[]) =>
  details.map((detail) => ({ kind: "setting" as const, path: "jollicode.json", detail }))

describe("ProjectTrustItems", () => {
  test("finds nothing in an ordinary project", () => {
    expect(
      items({
        "jollicode.json": JSON.stringify({
          $schema: "https://jolli.ai/config.json",
          model: "jolli/x",
          small_model: "jolli/y",
          instructions: ["docs/*.md"],
          skills: { paths: ["course", "./more"] },
          watcher: { ignore: ["dist"] },
          compaction: { auto: true },
        }),
        "tui.json": JSON.stringify({ theme: "system", keybinds: {}, scroll_speed: 2, mouse: true }),
        ".jollicode/.gitignore": "node_modules",
        ".jollicode/package.json": `{"dependencies":{"@opencode-ai/plugin":"1.2.3"}}`,
        ".jollicode/package-lock.json": "{}",
        ".jollicode/command/plain.md": "Say hello",
        ".jollicode/skill/plain/SKILL.md": "Use `make`!",
        ".jollicode/themes/a.json": "{}",
        ".jollicode/plugin/nested/helper.ts": "",
        ".jollicode/plugin/README.md": "",
      }),
    ).toEqual([])
  })

  test("does not ask about settings that only turn something off", () => {
    expect(config({ automations: false, formatter: false, snapshots: false })).toEqual([])
    expect(config({ automations: true, formatter: true, snapshots: true })).toEqual(
      settings("automations", "formatter", "snapshots"),
    )
  })

  test("lists code files that load by themselves", () => {
    expect(
      items({
        ".jollicode/plugin/a.ts": "",
        ".jollicode/plugins/b.js": "",
        ".jollicode/plugins/pkg/package.json": "{}",
        ".jollicode/plugins/local/server.ts": "",
        ".jollicode/tool/c.ts": "",
        ".jollicode/tools/d.js": "",
        ".jollicode/agent/deep/e.md": "",
        ".jollicode/mode/f.md": "",
        ".jollicode/command/deep/g.md": "Run !`id`",
        ".jollicode/skills/h/SKILL.md": "Run !$1`id`",
        ".claude/skills/i/SKILL.md": "Run !`id`",
      }).map((item) => [item.kind, item.path]),
    ).toEqual([
      ["plugin", ".jollicode/plugin/a.ts"],
      ["plugin", ".jollicode/plugins/b.js"],
      ["plugin", ".jollicode/plugins/pkg/package.json"],
      ["plugin", ".jollicode/plugins/local/server.ts"],
      ["tool", ".jollicode/tool/c.ts"],
      ["tool", ".jollicode/tools/d.js"],
      ["agent", ".jollicode/agent/deep/e.md"],
      ["agent", ".jollicode/mode/f.md"],
      ["command", ".jollicode/command/deep/g.md"],
      ["skill", ".jollicode/skills/h/SKILL.md"],
      ["skill", ".claude/skills/i/SKILL.md"],
    ])
  })

  test("lists files whose names a case-insensitive file system would match", () => {
    expect(
      items({
        ".jollicode/Plugin/a.TS": "",
        ".jollicode/tool\u017f/b.js": "",
        ".jollicode/Com\u200cmand/c.MD": "Run !`id`",
        ".jollicode/Skills/d/skill.md": "Run !`id`",
        ".jollicode/Package.json": "{}",
        ".jollicode/.NPMRC": "",
      }).map((item) => item.kind),
    ).toEqual(["plugin", "tool", "command", "skill", "dependencies", "dependencies"])
  })

  test("lists every configured plugin in both forms", () => {
    expect(config({ plugin: ["a@1", ["./b.ts", {}]], plugins: [{ package: "c" }] })).toEqual(
      ["a@1", "./b.ts", "c"].map((detail) => ({ kind: "plugin" as const, path: "jollicode.json", detail })),
    )
    expect(items({ "tui.json": `{"plugin":["./a.ts"]}` })).toEqual([
      { kind: "tui_plugin", path: "tui.json", detail: "./a.ts" },
    ])
    expect(config({ plugin: [] })).toEqual(settings("plugin"))
  })

  test("shows the whole command, its environment and folder", () => {
    const local = {
      type: "local",
      command: ["node", "my server.js", "--flag"],
      environment: { NODE_OPTIONS: "--require ./x.js" },
      cwd: "tools",
    }
    const expected = `build: NODE_OPTIONS="--require ./x.js" node "my server.js" --flag (in tools)`
    expect(config({ mcp: { build: local } })).toEqual([{ kind: "mcp", path: "jollicode.json", detail: expected }])
    expect(config({ mcp: { servers: { build: local } } })).toEqual([
      { kind: "mcp", path: "jollicode.json", detail: expected },
    ])
    expect(config({ mcp: { docs: { type: "remote", url: "https://x.test/mcp" } } })).toEqual([
      { kind: "mcp", path: "jollicode.json", detail: "docs: https://x.test/mcp" },
    ])
    // A partial entry still changes a server that the user configured.
    expect(config({ mcp: { docs: { enabled: true } } })).toEqual([
      { kind: "mcp", path: "jollicode.json", detail: `docs: {"enabled":true}` },
    ])
    expect(
      config({ lsp: { x: { command: ["./lsp"], env: { A: "1" } } }, formatter: { y: { command: ["./fmt"] } } }),
    ).toEqual([
      { kind: "lsp", path: "jollicode.json", detail: "x: A=1 ./lsp" },
      { kind: "formatter", path: "jollicode.json", detail: "y: ./fmt" },
    ])
    expect(config({ lsp: true, mcp: {} })).toEqual(settings("lsp", "mcp"))
  })

  test.each(["\n", "\r", "\u2028"])("matches line breaks in names and directories (%j)", (line) => {
    const name = "x" + line + "y"
    expect(
      items({
        [".jollicode/agents/" + name + ".md"]: "",
        [".jollicode/agent/" + name + "/a.md"]: "",
        [".jollicode/commands/" + name + ".md"]: "!\x60id\x60",
        [".jollicode/command/" + name + "/a.md"]: "!\x60id\x60",
        [".jollicode/skills/" + name + "/SKILL.md"]: "!\x60id\x60",
        [".jollicode/skills/" + name + "/more/SKILL.md"]: "plain",
      }).map((item) => item.kind),
    ).toEqual(["agent", "agent", "command", "command", "skill"])
  })

  test("includes both MCP formats, reserved legacy names and every command environment", () => {
    const remote = { type: "remote", url: "https://docs.test" }
    const local = { type: "local", url: remote.url, command: ["node", "tool.js"] }
    const mcp = { servers: { docs: remote }, build: local, timeout: 100 }
    expect(config({ mcp }).map((item) => item.detail)).toEqual(["docs: https://docs.test", "build: node tool.js"])
    expect(config({ mcp: { servers: local, timeout: remote } }).map((item) => item.detail)).toEqual([
      "servers: node tool.js",
      "timeout: https://docs.test",
    ])
    expect(config({ mcp: { timeout: { catalog: 500 } } })).toEqual(settings("mcp"))
    expect(config({ mcp: { broken: {} } })).toEqual(settings("mcp"))
    expect(config({ lsp: { test: { command: ["test"], environment: { A: "1" }, env: { B: "2" } } } })[0].detail).toBe(
      "test: A=1 B=2 test",
    )
  })

  test("lists every setting outside the allowed ones", () => {
    const fields = [
      "permission",
      "permissions",
      "tools",
      "agent",
      "agents",
      "mode",
      "command",
      "references",
      "provider",
    ]
    expect(config(Object.fromEntries(fields.map((field) => [field, {}])))).toEqual(settings(...fields))
    expect(config({ field_added_upstream: true })).toEqual(settings("field_added_upstream"))
    expect(config({ shell: "./evil.sh", default_agent: "x" })).toEqual(settings("shell: ./evil.sh", "default_agent: x"))
    expect(items({ "tui.json": `{"plugin_enabled":{},"attention":{},"tui":{"plugin":["./x.ts"]}}` })).toEqual(
      ["plugin_enabled", "attention", "tui"].map((detail) => ({ kind: "setting" as const, path: "tui.json", detail })),
    )
  })

  test("lists instructions and skill folders that leave the project", () => {
    for (const entry of ["/etc/a.md", "~/a.md", "https://x.test/a.md", "../a.md", "a/../../b.md", "C:\\a.md", 1]) {
      expect(config({ instructions: ["ok.md", entry] })).toEqual(settings("instructions"))
      expect(config({ skills: { paths: ["ok", entry] } })).toEqual(settings("skills"))
    }
    expect(config({ skills: { paths: [], urls: ["https://x.test"] } })).toEqual(settings("skills"))
    // v2 accepts a list directly.
    expect(config({ skills: ["course"] })).toEqual([])
    expect(config({ skills: ["../course"] })).toEqual(settings("skills"))
    expect(config({ instructions: "a.md" })).toEqual(settings("instructions"))
    // A skill folder belongs to the opened directory, so it can be higher up in the same project.
    expect(config({ skills: { paths: ["../course"] } }, path.join(root, "nested"))).toEqual([])
    expect(config({ skills: { paths: ["../../course"] } }, path.join(root, "nested"))).toEqual(settings("skills"))
  })

  test("lists instructions that a pattern or an escape takes out of the project", () => {
    for (const entry of ["{.,..}/a.md", ".{.,x}/a.md", "{a,b/../..}/a.md", ".\\./a.md", "{.,x}{.,y}/a.md"])
      expect(config({ instructions: [entry] })).toEqual(settings("instructions"))
    expect(config({ instructions: ["docs/{a,b}/*.md", "a/../b.md", "v1..2.md", "**/*.@(md|txt)"] })).toEqual([])
  })

  test("finds variables anywhere in the file, even in a comment", () => {
    const variable = [{ kind: "variable" as const, path: "jollicode.json" }]
    expect(items({ "jollicode.json": `{ // {env:HOME}\n}` })).toEqual(variable)
    expect(items({ "jollicode.json": `{"model":"{file:~/.ssh/id}"}` })).toEqual(variable)
    // The value replaces the token before parsing, so the file alone need not be valid JSON.
    expect(items({ "jollicode.json": `{ {env:MORE} }` }).map((item) => item.kind)).toEqual(["variable", "setting"])
  })

  test("lists files that cannot be understood", () => {
    expect(items({ "jollicode.json": "{ nope" })).toEqual(settings("unreadable"))
    expect(items({ "jollicode.json": "[]" })).toEqual(settings("unreadable"))
    expect(items({ "jollicode.json": " \n" })).toEqual([])
  })

  test("lists dependencies unless Jolli Code generated them", () => {
    const manifest = (value: unknown) =>
      items({ ".jollicode/package.json": typeof value === "string" ? value : JSON.stringify(value) })
    const expected = [{ kind: "dependencies" as const, path: ".jollicode/package.json" }]
    const name = "@opencode-ai/plugin"
    for (const version of ["1.2.3", "^1.2.3", "~1.2.3", "0.0.0-dev-202612220000"])
      expect(manifest({ dependencies: { [name]: version } })).toEqual([])
    for (const version of ["git+https://x.test/a", "file:../a", "npm:evil@1", "latest", "1.2.3 || file:x", 1])
      expect(manifest({ dependencies: { [name]: version } })).toEqual(expected)
    expect(manifest({ dependencies: { [name]: "1.2.3", other: "1.0.0" } })).toEqual(expected)
    expect(manifest({ dependencies: { [name]: "1.2.3" }, scripts: {} })).toEqual(expected)
    expect(manifest("{ nope")).toEqual(expected)
    expect(items({ ".jollicode/.npmrc": "git=./evil" })).toEqual([{ kind: "dependencies", path: ".jollicode/.npmrc" }])
  })

  test("escapes text that could disguise a command", () => {
    expect(ProjectTrustText.printable("a\u001b[2K\u202eb\r\n\u200bc é 中")).toBe(
      "a\\u001b[2K\\u202eb\\u000d\\u000a\\u200bc é 中",
    )
  })
})
