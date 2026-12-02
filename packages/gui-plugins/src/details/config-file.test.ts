import { expect, test } from "bun:test"
import { serviceConfigFile, serviceSetupCopy, serviceSetupTarget } from "./config-file"
import en from "./i18n/en"
import zh from "./i18n/zh"

const selectedDirectory = (...input: Parameters<typeof serviceSetupTarget>) => serviceSetupTarget(...input).directory

const global = "/home/kit/.config/opencode/opencode.jsonc"

const project = "/work/acme/.opencode/opencode.jsonc"

test("setup keeps localized copy and shows the app brand for the built-in server", () => {
  expect(serviceSetupCopy(en["setup.mcp"], true)).toBe("Add a server with Jolli Code")
  expect(serviceSetupCopy(zh["setup.mcp"], true)).toBe("用 Jolli Code 添加服务器")
  expect(serviceSetupCopy(en["setup.mcp.prompt"], true)).toContain("global Jolli Code config")
  expect(serviceSetupCopy(en["setup.mcp.prompt"], false)).toBe(en["setup.mcp.prompt"])
  expect(serviceSetupCopy(en["setup.mcp.projectPrompt"], true)).toBe(en["setup.mcp.projectPrompt"])
})

test("a project file that sets a service without entries does not hide the global file's entries", () => {
  const entries = [
    {
      type: "document" as const,
      path: global,
      info: {
        mcp: { servers: { atlas: { type: "remote" as const, url: "https://atlas.example" } } },
        plugins: ["opencode-tidewater"],
      },
    },
    {
      type: "document" as const,
      path: project,
      info: { mcp: {}, plugins: [] },
    },
    { type: "document" as const, path: "/work/acme/.opencode/agents/review.md", info: {} },
  ]

  expect(serviceConfigFile(entries, "mcp")).toBe(global)
  expect(serviceConfigFile(entries, "plugins")).toBe(global)
  // Nothing lists skills, so the first file, the global one, is where they would go.
  expect(serviceConfigFile(entries, "skills")).toBe(global)
})

test("a file that only sets a service still wins over one that never mentions it", () => {
  const entries = [
    { type: "document" as const, path: global, info: {} },
    { type: "document" as const, path: project, info: { mcp: {} } },
  ]

  expect(serviceConfigFile(entries, "mcp")).toBe(project)
  expect(serviceConfigFile([], "mcp")).toBeUndefined()
})

test("setup sessions run in the global configuration's directory, never an ancestor project's", () => {
  // In the server's order: global files and root, an ancestor's config outside the worktree, then the project's.
  const ancestor = "/work/opencode.json"
  const projectRoot = { type: "directory" as const, path: "/work/acme/.opencode" }

  const entries = [
    { type: "document" as const, path: global, info: {} },
    { type: "directory" as const, path: "/home/kit/.config/opencode" },
    { type: "document" as const, path: ancestor, info: {} },
    { type: "document" as const, path: project, info: {} },
    projectRoot,
  ]

  expect(selectedDirectory(entries, "/work/acme")).toBe("/home/kit/.config/opencode")
  // With global configuration off, the ancestor's directory is still not taken for the global one.
  expect(
    selectedDirectory(
      [{ type: "document", path: ancestor, info: {} }, { type: "document", path: project, info: {} }, projectRoot],
      "/work/acme",
    ),
  ).toBe("/work/acme")
  expect(selectedDirectory([{ type: "directory", path: "C:\\work\\.jollicode\\" }], "C:\\work\\acme")).toBe(
    "C:\\work\\acme",
  )
})

test("a global override can use a dot directory outside the project tree", () => {
  expect(selectedDirectory([{ type: "directory", path: "/home/kit/.jollicode" }], "/work/acme")).toBe(
    "/home/kit/.jollicode",
  )
  expect(selectedDirectory([{ type: "directory", path: "C:\\Configs\\.opencode\\" }], "c:\\work\\acme")).toBe(
    "C:\\Configs\\.opencode",
  )
  expect(selectedDirectory([{ type: "directory", path: "C:\\Work\\.jollicode\\" }], "c:\\work\\acme")).toBe(
    "c:\\work\\acme",
  )
})

test.each([
  { global: "/home/kit/.jollicode", project: "/home/kit/work" },
  { global: "C:\\Users\\kit\\.jollicode", project: "c:\\Users\\kit\\work" },
])("setup honors global scope for $global", (input) => {
  expect(
    serviceSetupTarget(
      [
        { type: "directory", path: input.project, scope: "project" },
        { type: "directory", path: input.global, scope: "global" },
      ],
      input.project,
    ),
  ).toEqual({ directory: input.global, scope: "global" })
})

test.each(["managed", "project"] as const)("a %s config source falls back to project setup", (scope) => {
  const project = "/work/acme"
  expect(serviceSetupTarget([{ type: "directory", path: "/custom", scope }], project)).toEqual({
    directory: project,
    scope: "project",
  })
})
