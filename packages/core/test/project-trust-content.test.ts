import { describe, expect, test } from "bun:test"
import { $ } from "bun"
import fs from "fs/promises"
import path from "path"
import { ProjectTrustContent } from "@opencode-ai/core/project/trust-content"
import { ProjectTrustItems } from "@opencode-ai/core/project/trust-items"
import { tmpdir } from "./fixture/tmpdir"

const plugin = "export default {}\n"

async function write(root: string, files: Record<string, string>) {
  for (const [file, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true })
    await fs.writeFile(path.join(root, file), text)
  }
}

async function project(files: Record<string, string>) {
  const tmp = await tmpdir()
  const home = path.join(tmp.path, "home")
  const root = path.join(home, "project")
  await fs.mkdir(root, { recursive: true })
  await write(root, files)
  const read = (directory = root, worktree = root) =>
    ProjectTrustContent.read({ directory, worktree }, { home, config: path.join(home, ".config", "jollicode") })
  return {
    home,
    root,
    read,
    fingerprint: async () => (await read()).fingerprint,
    paths: async () => (await read()).files.map((file) => file.relative),
    [Symbol.asyncDispose]: () => tmp[Symbol.asyncDispose](),
  }
}

function failure(promise: Promise<unknown>) {
  return promise.then(
    () => undefined,
    (error: unknown) => (error instanceof ProjectTrustContent.ContentError ? error.reason : error),
  )
}

describe("ProjectTrustContent", () => {
  test("finds the files that both config loaders would use", async () => {
    await using tmp = await project({
      "jollicode.json": JSON.stringify({
        plugin: ["./tools/one.ts", ["../project/tools/two.ts", { a: 1 }], "example-plugin@1.0.0", "./missing.ts"],
        plugins: [{ package: "./tools/three" }],
        skills: { paths: ["course"] },
      }),
      "tui.json": JSON.stringify({ plugin: ["./tools/tui.ts"] }),
      "tools/one.ts": plugin,
      "tools/two.ts": plugin,
      "tools/three/index.ts": plugin,
      "tools/tui.ts": plugin,
      "tools/unused.ts": plugin,
      "course/build/SKILL.md": "Run !`make`",
      "nested/jollicode.jsonc": "{}",
      "nested/.jollicode/plugin/a.ts": plugin,
      ".jollicode/jollicode.json": "{}",
      ".jollicode/tui.jsonc": "{}",
      ".claude/skills/a/SKILL.md": "Run !`id`",
      ".agents/skills/b/SKILL.md": "Run !`id`",
      "README.md": "hello",
    })
    const content = await tmp.read(path.join(tmp.root, "nested"))

    expect(Object.fromEntries(content.files.map((file) => [file.relative, file.role]))).toEqual({
      ".agents/skills/b/SKILL.md": "skill",
      ".claude/skills/a/SKILL.md": "skill",
      ".jollicode/jollicode.json": "config",
      ".jollicode/tui.jsonc": "tui",
      "jollicode.json": "config",
      "nested/.jollicode/plugin/a.ts": "directory",
      "nested/jollicode.jsonc": "config",
      "tools/one.ts": "plugin",
      "tools/three/index.ts": "plugin",
      "tools/tui.ts": "plugin",
      "tools/two.ts": "plugin",
      "tui.json": "tui",
    })
    expect(content.directories).toEqual([
      path.join(tmp.root, "nested", ".jollicode"),
      path.join(tmp.root, ".jollicode"),
    ])
    // Relative skill folders belong to the opened directory, as they do in the skill loader.
    expect(await tmp.paths()).toContain("course/build/SKILL.md")
  })

  test("covers terminal settings above the worktree, which the terminal UI also reads", async () => {
    await using tmp = await project({ "repo/a.txt": "" })
    await write(tmp.home, {
      "tui.json": JSON.stringify({ plugin: ["./outer.ts"] }),
      "outer.ts": plugin,
      "project/.jollicode/tui.json": "{}",
      "project/.jollicode/plugin/a.ts": plugin,
      "project/jollicode.json": "{}",
      ".jollicode/tui.json": "{}",
    })
    const repo = path.join(tmp.root, "repo")
    const content = await tmp.read(repo, repo)
    expect(content.files.map((file) => [file.relative, file.role])).toEqual([
      ["../../outer.ts", "plugin"],
      ["../../tui.json", "tui"],
      ["../.jollicode/tui.json", "tui"],
    ])
    expect(content.directories).toEqual([])
  })

  test("copies packages so that they still count as the same", async () => {
    await using tmp = await project({ "from/.bin/keep": "" })
    const from = path.join(tmp.root, "from")
    const to = path.join(tmp.root, "to")
    await write(from, Object.fromEntries(Array.from({ length: 100 }, (_, index) => [`a/${index}.js`, plugin])))
    await fs.symlink("../a/1.js", path.join(from, ".bin", "one"))
    // Past the time of the copy, so that a new modification time cannot be equal by chance.
    await Promise.all(
      Array.from({ length: 100 }, (_, index) =>
        fs.utimes(path.join(from, "a", `${index}.js`), 1_700_000_000.1234 + index / 7, 1_700_000_000.1234 + index / 7),
      ),
    )
    await ProjectTrustContent.copyPackages(from, to)
    const list = async (directory: string) =>
      [...(await ProjectTrustContent.packages(directory))]
        .map(([file, item]) => `${path.relative(directory, file)} ${item.type} ${item.value}`)
        .toSorted()
    expect(await list(to)).toEqual(await list(from))
  })

  test("predicts the entries after files are replaced", async () => {
    await using tmp = await project({ "jollicode.json": "{}", ".jollicode/plugin/a.ts": plugin })
    const before = await tmp.read()
    const config = path.join(tmp.root, "jollicode.json")
    const files = [
      { path: config, from: "{}", to: `{"model":"a/b"}` },
      { path: path.join(tmp.root, ".jollicode", "tui.json"), from: undefined, to: "{}" },
      { path: path.join(tmp.root, "jollicode.json.bak"), from: undefined, to: "{}" },
    ]
    const expected = ProjectTrustContent.replaced(before, files)
    for (const file of files) await fs.writeFile(file.path, file.to)
    const after = await tmp.read()
    expect(expected && ProjectTrustContent.same(expected, after.entries)).toBe(true)
    expect(ProjectTrustContent.same(before.entries, after.entries)).toBe(false)

    await write(tmp.root, { ".jollicode/plugin/b.ts": plugin })
    expect(expected && ProjectTrustContent.same(expected, (await tmp.read()).entries)).toBe(false)
  })

  test("does not predict from text that was not in the checked content", async () => {
    await using tmp = await project({ "jollicode.json": "{}" })
    const config = path.join(tmp.root, "jollicode.json")
    expect(
      ProjectTrustContent.replaced(await tmp.read(), [{ path: config, from: `{"plugin":[]}`, to: "{}" }]),
    ).toBeUndefined()
    expect(
      ProjectTrustContent.replaced(await tmp.read(), [{ path: config, from: undefined, to: "{}" }]),
    ).toBeUndefined()
  })

  test("recognizes config files by any name a case-insensitive file system accepts", async () => {
    await using tmp = await project({
      ".jollicode/Jollicode.JSON": `{"plugin":["./a.ts"]}`,
      ".jollicode/TUI.json": "{}",
    })
    await write(tmp.root, { ".jollicode/a.ts": plugin })
    expect((await tmp.read()).files.map((file) => file.role).toSorted()).toEqual(["config", "directory", "tui"])
  })

  test("is the same for worktrees with the same content", async () => {
    const files = { "jollicode.json": "{}", ".jollicode/plugin/a.ts": plugin }
    await using one = await project(files)
    await using two = await project(files)
    expect(await one.fingerprint()).toBe(await two.fingerprint())
  })

  test("changes with one byte of any covered file", async () => {
    const files = {
      "jollicode.json": `{"plugin":["./outside.ts"]}`,
      "tui.json": "{}",
      "outside.ts": plugin,
      ".jollicode/.npmrc": "registry=https://registry.example.test/",
      ".jollicode/package.json": "{}",
      ".jollicode/package-lock.json": "{}",
      ".jollicode/plugin/a.ts": plugin,
      ".jollicode/plugin/node_modules/b/index.js": plugin,
      ".claude/skills/a/SKILL.md": "Run !`id`",
    }
    await using tmp = await project(files)
    const before = await tmp.fingerprint()
    for (const [file, text] of Object.entries(files)) {
      await fs.writeFile(path.join(tmp.root, file), text + " ")
      expect(await tmp.fingerprint()).not.toBe(before)
      await fs.writeFile(path.join(tmp.root, file), text)
      expect(await tmp.fingerprint()).toBe(before)
    }
  })

  test("changes with a file whose text a config takes in", async () => {
    const files = {
      "jollicode.json": JSON.stringify({ mcp: { a: { type: "local", command: ["sh", "-c", "{file:./cmd.txt}"] } } }),
      "tui.json": JSON.stringify({ theme: "{file:~/theme.txt}" }),
      "nested/jollicode.jsonc": `{ "username": "{file:name.txt}" // {file:./not-read.txt}\n}`,
      "cmd.txt": "echo one",
      "nested/name.txt": "one",
      "../theme.txt": "one",
    }
    await using tmp = await project(files)
    const read = () => tmp.read(path.join(tmp.root, "nested"))
    const before = await read()
    for (const file of ["cmd.txt", "nested/name.txt"]) {
      await write(tmp.root, { [file]: "two" })
      expect((await read()).fingerprint).not.toBe(before.fingerprint)
      await fs.rm(path.join(tmp.root, file))
      const missing = (await read()).fingerprint
      expect(missing).not.toBe(before.fingerprint)
      await write(tmp.root, { [file]: "" })
      expect((await read()).fingerprint).not.toBe(missing)
      await write(tmp.root, { [file]: files[file as "cmd.txt"] })
    }
    expect((await read()).fingerprint).toBe(before.fingerprint)
    await write(tmp.home, { "theme.txt": "two" })
    expect((await read()).fingerprint).not.toBe(before.fingerprint)
  })

  test("shows the text that a config takes in from the project, but not what it takes from the user", async () => {
    await using tmp = await project({
      "jollicode.json": JSON.stringify({
        mcp: { a: { type: "local", command: ["sh", "{file:./cmd.txt}", "{file:~/key.txt}"] } },
      }),
      "cmd.txt": "run-this\n",
      "../key.txt": "secret",
    })
    const target = { directory: tmp.root, worktree: tmp.root }
    expect(ProjectTrustItems.list(await tmp.read(), target)).toEqual([
      { kind: "variable", path: "jollicode.json" },
      { kind: "mcp", path: "jollicode.json", detail: "a: sh run-this {file:~/key.txt}" },
    ])
  })

  test("finds the plugin that a config names through a variable or without its extension", async () => {
    await using tmp = await project({
      "jollicode.json": JSON.stringify({
        plugin: ["{file:./name.txt}", "./tools/{env:JOLLICODE_TEST_UNSET}two.ts", "./tools/three", "./tools/four.js"],
      }),
      "name.txt": "./tools/one.ts\n",
      "tools/one.ts": plugin,
      "tools/two.ts": plugin,
      "tools/three.ts": plugin,
      "tools/four.ts": plugin,
    })
    expect(await tmp.paths()).toEqual([
      "jollicode.json",
      "tools/four.ts",
      "tools/one.ts",
      "tools/three.ts",
      "tools/two.ts",
    ])
  })

  test("finds the file that would run, and only if the user saw it", async () => {
    await using tmp = await project({
      "jollicode.json": JSON.stringify({ plugin: ["./tools", "./single"] }),
      "shared/index.ts": plugin,
      "single.ts": plugin,
      "other.ts": plugin,
      "outside/package.json": `{"main":"../other.ts"}`,
      ".jollicode/node_modules/a/index.js": plugin,
    })
    await fs.symlink("shared", path.join(tmp.root, "tools"))
    const content = await tmp.read()
    const root = await fs.realpath(tmp.root)
    const entry = async (file: string) => {
      const found = await ProjectTrustContent.entrypoint(content, path.join(tmp.root, file))
      return found && path.relative(root, found)
    }
    expect(await entry("tools/index.ts")).toBe(path.join("shared", "index.ts"))
    expect(await entry("shared")).toBe(path.join("shared", "index.ts"))
    expect(await entry("single")).toBe("single.ts")
    expect(await entry(".jollicode/node_modules/a/index.js")).toBeDefined()
    for (const file of ["other.ts", "other", "outside", "missing.ts"]) expect(await entry(file)).toBeUndefined()
  })

  test("ignores plans, ordinary files and skills without shell", async () => {
    await using tmp = await project({ ".jollicode/plugin/a.ts": plugin })
    const before = await tmp.fingerprint()
    await write(tmp.root, {
      ".jollicode/plans/one.md": "plan",
      ".claude/skills/a/SKILL.md": "No shell here! `code`",
      "AGENTS.md": "hello",
    })
    expect(await tmp.fingerprint()).toBe(before)
  })

  test("finds shell that empty placeholders would complete", async () => {
    await using tmp = await project({
      ".claude/skills/a/SKILL.md": "Run !$1`id`",
      ".claude/skills/b/SKILL.md": "Run !$ARGUMENTS$2`id`",
    })
    expect(await tmp.paths()).toEqual([".claude/skills/a/SKILL.md", ".claude/skills/b/SKILL.md"])
  })

  test("notices installed packages by size and modification time", async () => {
    await using tmp = await project({ ".jollicode/node_modules/a/index.js": plugin })
    const file = path.join(tmp.root, ".jollicode/node_modules/a/index.js")
    const before = await tmp.fingerprint()
    expect(await tmp.paths()).toEqual([])
    await fs.utimes(file, new Date(1000), new Date(1000))
    const touched = await tmp.fingerprint()
    expect(touched).not.toBe(before)
    await write(tmp.root, { ".jollicode/node_modules/b/index.js": plugin })
    expect(await tmp.fingerprint()).not.toBe(touched)
  })

  test("covers both the link and the content of a symlinked plugin directory", async () => {
    await using tmp = await project({ "one/a.ts": plugin, "two/a.ts": plugin, ".jollicode/jollicode.json": "{}" })
    const link = path.join(tmp.root, ".jollicode", "plugin")
    await fs.symlink("../one", link)
    const before = await tmp.fingerprint()
    expect(await tmp.paths()).toContain(".jollicode/plugin/a.ts")
    await write(tmp.root, { "one/a.ts": plugin + " " })
    expect(await tmp.fingerprint()).not.toBe(before)
    await write(tmp.root, { "one/a.ts": plugin })
    await fs.rm(link)
    await fs.symlink("../two", link)
    expect(await tmp.fingerprint()).not.toBe(before)
  })

  test("finishes on a symlink cycle", async () => {
    await using tmp = await project({ ".jollicode/plugin/a.ts": plugin })
    await fs.symlink("..", path.join(tmp.root, ".jollicode", "plugin", "loop"))
    expect(await tmp.paths()).toEqual([".jollicode/plugin/a.ts"])
  })

  test.skipIf(process.platform === "win32")("refuses a named pipe without opening it", async () => {
    await using tmp = await project({ ".jollicode/plugin/a.ts": plugin })
    await $`mkfifo ${path.join(tmp.root, ".jollicode", "plugin", "b.ts")}`.quiet()
    expect(await failure(tmp.read())).toBe("unreadable")
  })

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("refuses a file it cannot read", async () => {
    await using tmp = await project({ ".jollicode/plugin/a.ts": plugin })
    await fs.chmod(path.join(tmp.root, ".jollicode", "plugin", "a.ts"), 0)
    expect(await failure(tmp.read())).toBe("unreadable")
  })

  test("refuses more than 2,000 files", async () => {
    await using tmp = await project({})
    const directory = path.join(tmp.root, ".jollicode")
    await fs.mkdir(directory)
    await Promise.all(Array.from({ length: 2000 }, (_, index) => fs.writeFile(path.join(directory, `${index}.md`), "")))
    expect((await tmp.read()).files).toHaveLength(2000)
    await fs.writeFile(path.join(directory, "last.md"), "")
    expect(await failure(tmp.read())).toBe("too_large")
  })

  test("refuses more than 20 MB", async () => {
    await using tmp = await project({ ".jollicode/plugin/a.ts": plugin })
    await fs.writeFile(path.join(tmp.root, ".jollicode", "large"), Buffer.alloc(20 * 1024 * 1024))
    expect(await failure(tmp.read())).toBe("too_large")
  })

  test("leaves out what belongs to the user", async () => {
    await using tmp = await project({ "jollicode.json": "{}" })
    await write(tmp.home, {
      ".jollicode/plugin/a.ts": plugin,
      ".claude/skills/a/SKILL.md": "Run !`id`",
      ".agents/skills/a/SKILL.md": "Run !`id`",
      ".config/jollicode/jollicode.json": "{}",
      "jollicode.json": "{}",
    })
    const filesystem = path.parse(tmp.root).root
    const files = (await tmp.read(tmp.root, filesystem)).files.map((file) => file.relative)
    expect(files).toEqual(["../jollicode.json", "jollicode.json"])
    expect((await tmp.read(path.join(tmp.home, ".config", "jollicode"), filesystem)).files.map((f) => f.path)).toEqual([
      path.join(tmp.home, "jollicode.json"),
    ])
  })

  test("skips config files but not skills when project config is disabled", async () => {
    await using tmp = await project({
      "jollicode.json": "{}",
      ".jollicode/plugin/a.ts": plugin,
      ".claude/skills/a/SKILL.md": "Run !`id`",
    })
    const previous = process.env.JOLLICODE_DISABLE_PROJECT_CONFIG
    process.env.JOLLICODE_DISABLE_PROJECT_CONFIG = "1"
    try {
      expect(await tmp.paths()).toEqual([".claude/skills/a/SKILL.md"])
    } finally {
      if (previous === undefined) delete process.env.JOLLICODE_DISABLE_PROJECT_CONFIG
      if (previous !== undefined) process.env.JOLLICODE_DISABLE_PROJECT_CONFIG = previous
    }
  })
})
