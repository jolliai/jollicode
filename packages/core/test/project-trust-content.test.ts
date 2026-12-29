import { Effect, Layer } from "effect"
import { ConfigDiscovery } from "@opencode/core/config/discovery"
import { Location } from "@opencode/core/location"
import { AbsolutePath } from "@opencode/core/schema"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { location } from "./fixture/location"
import { describe, expect, test } from "bun:test"
import { $ } from "bun"
import fs from "fs/promises"
import path from "path"
import { ProjectTrustContent } from "@opencode/core/project/trust-content"
import { ProjectTrustItems } from "@opencode/core/project/trust-items"
import { ProjectTrustModules } from "@opencode/core/project/trust-modules"
import { withEnv } from "./fixture/env"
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
  const read = async (directory = root, worktree = root, disabled = false, isolated = false) => {
    const global = Global.make({home, config: path.join(home, ".config", "jollicode")})
    const sources = await Effect.runPromise(
      ConfigDiscovery.discover({project: !disabled}).pipe(
        Effect.provide(Layer.mergeAll(
          AppNodeBuilder.build(FSUtil.node),
          Layer.succeed(Global.Service, global),
          Layer.succeed(Location.Service, Location.Service.of(location({ directory: AbsolutePath.make(directory) }))),
        )),
      ),
    )
    return ProjectTrustContent.read({ directory, worktree }, global, sources, isolated)
  }
  return {
    home,
    root,
    read,
    fingerprint: async () => (await read()).fingerprint,
    paths: async () => (await read()).files.map((file) => file.relative),
    [Symbol.asyncDispose]: () => tmp[Symbol.asyncDispose](),
  }
}

async function listed(tmp: Awaited<ReturnType<typeof project>>) {
  const items = ProjectTrustItems.list(await tmp.read(), { directory: tmp.root, worktree: tmp.root })
  return items.map((item) => [item.kind, item.path]).toSorted((a, b) => (a[1] < b[1] ? -1 : 1))
}

async function checkInputs(tmp: Awaited<ReturnType<typeof project>>, before: string, inputs: string[]) {
  for (const file of inputs) {
    await write(tmp.root, { [file]: plugin + " " })
    expect(await tmp.fingerprint(), file).not.toBe(before)
    await write(tmp.root, { [file]: plugin })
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

  test("covers both server and terminal settings above the worktree", async () => {
    await using tmp = await project({ "repo/a.txt": "" })
    await write(tmp.home, {
      "tui.json": JSON.stringify({ plugin: ["./outer.ts"] }),
      "outer.ts": plugin,
      "project/.jollicode/tui.json": "{}",
      "project/.jollicode/plugin/a.ts": 'import "demo"',
      "project/.jollicode/node_modules/demo/index.js": plugin,
      "project/jollicode.json": "{}",
      ".jollicode/tui.json": "{}",
    })
    const repo = path.join(tmp.root, "repo")
    const content = await tmp.read(repo, repo)
    expect(content.files.map((file) => [file.relative, file.role])).toEqual([
      ["../../outer.ts", "plugin"],
      ["../../tui.json", "tui"],
      ["../.jollicode/plugin/a.ts", "directory"],
      ["../.jollicode/tui.json", "tui"],
      ["../jollicode.json", "config"],
    ])
    expect(content.directories).toEqual([path.join(tmp.root, ".jollicode")])
    await write(tmp.root, { ".jollicode/node_modules/demo/index.js": plugin + " " })
    expect((await tmp.read(repo, repo)).fingerprint).not.toBe(content.fingerprint)
  })

  test("fingerprints linked workspace content under the dependency path without project size limits", async () => {
    const modules = ".jollicode/skills/demo/node_modules"
    const source = "packages/demo/index.js"
    await using tmp = await project({ [source]: plugin, [modules + "/keep"]: "" })
    const directory = path.join(tmp.root, modules)
    const workspace = path.join(tmp.root, "packages/demo")
    await fs.symlink(path.relative(directory, workspace), path.join(directory, "demo"), "dir")
    await fs.symlink(path.relative(directory, workspace), path.join(directory, "duplicate"), "dir")
    await fs.symlink(".", path.join(workspace, "self"), "dir")
    await fs.symlink("missing", path.join(directory, "broken"))
    await fs.truncate(path.join(tmp.root, source), 21 * 1024 * 1024)
    const before = await tmp.read()
    expect(before.files).toHaveLength(0)
    const logical = path.join(directory, "demo/index.js")
    expect(before.entries.has(ProjectTrustContent.key(tmp.root, logical, "package"))).toBe(true)
    expect([...before.entries.keys()].filter((name) => name.includes("index.js"))).toHaveLength(1)
    expect(before.entries.get(ProjectTrustContent.key(tmp.root, path.join(directory, "broken"), "link"))).toBe("missing")
    await write(tmp.root, { [source]: plugin })
    expect(await tmp.fingerprint()).not.toBe(before.fingerprint)
  })

  test("tracks linked files across checkouts and terminates on a link back to the repository", async () => {
    const files = { ".jollicode/node_modules/keep": "", "bin/tool.js": plugin }
    await using first = await project(files)
    await using second = await project(files)
    for (const tmp of [first, second]) {
      const modules = path.join(tmp.root, ".jollicode/node_modules")
      await fs.symlink(path.join(tmp.root, "bin/tool.js"), path.join(modules, "tool.js"))
    }
    const before = await first.fingerprint()
    expect(await second.fingerprint()).toBe(before)
    await write(first.root, { "bin/tool.js": plugin + " " })
    expect(await first.fingerprint()).not.toBe(before)
    await fs.symlink("../..", path.join(first.root, ".jollicode/node_modules/repo"), "dir")
    await write(first.root, { "settings.json": "{}", ".git/index": "first" })
    await fs.symlink("settings.json", path.join(first.root, "jollicode.json"))
    const content = await first.read()
    const logical = path.join(first.root, ".jollicode/node_modules/repo/bin/tool.js")
    expect(content.entries.has(ProjectTrustContent.key(first.root, logical, "package"))).toBe(true)
    const edit = { path: path.join(first.root, "jollicode.json"), from: "{}", to: '{"mcp":{}}' }
    const expected = ProjectTrustContent.replaced(content, [edit])
    await write(first.root, { "jollicode.json": edit.to, ".git/index": "second" })
    expect(expected && ProjectTrustContent.same(expected, (await first.read()).entries)).toBe(true)
  })

  test("records external dependency links without reading their targets, including indirect links", async () => {
    await using tmp = await project({ ".jollicode/node_modules/keep": "", ".jollicode/skills/demo/SKILL.md": "Demo" })
    const modules = path.join(tmp.root, ".jollicode/node_modules")
    const outside = path.join(tmp.home, "external")
    await write(outside, { "index.js": plugin })
    await fs.symlink(outside, path.join(modules, "direct"), "dir")
    await fs.symlink(outside, path.join(tmp.root, "alias"), "dir")
    await fs.symlink("../../alias", path.join(modules, "indirect"), "dir")
    await fs.symlink(outside, path.join(tmp.root, ".jollicode/skills/demo/node_modules"), "dir")
    await fs.symlink(path.join(outside, "index.js"), path.join(modules, "file.js"))
    const before = await tmp.read()
    expect([...before.entries.keys()].some((key) => key.includes("index.js"))).toBe(false)
    await write(outside, { "index.js": plugin + " ", "added.js": plugin })
    expect(await tmp.fingerprint()).toBe(before.fingerprint)
    await write(tmp.home, { "other/index.js": plugin })
    await fs.unlink(path.join(tmp.root, "alias"))
    await fs.symlink(path.join(tmp.home, "other"), path.join(tmp.root, "alias"), "dir")
    const changed = await tmp.fingerprint()
    expect(changed).not.toBe(before.fingerprint)
    const alias = path.join(tmp.home, "opened")
    await fs.symlink(tmp.root, alias, "dir")
    await fs.unlink(path.join(modules, "indirect"))
    await fs.symlink(path.join(alias, "alias"), path.join(modules, "indirect"), "dir")
    const viaAlias = await tmp.read(alias, alias)
    await fs.unlink(path.join(tmp.root, "alias"))
    await fs.symlink(outside, path.join(tmp.root, "alias"), "dir")
    expect((await tmp.read(alias, alias)).fingerprint).not.toBe(viaAlias.fingerprint)
    await fs.unlink(path.join(modules, "indirect"))
    await fs.symlink("../../alias", path.join(modules, "indirect"), "dir")
    expect(await tmp.fingerprint()).toBe(before.fingerprint)
    await fs.unlink(path.join(modules, "direct"))
    expect(await tmp.fingerprint()).not.toBe(before.fingerprint)
  })

  test("tracks linked workspace files independently of the declared entry points", async () => {
    await using tmp = await project({
      ".jollicode/node_modules/keep": "",
      "demo/package.json": JSON.stringify({ main: "./src/index.js" }),
      "demo/src/index.js": 'import "../build/index.js"',
      "generated/index.js": plugin,
    })
    await fs.symlink("../../demo", path.join(tmp.root, ".jollicode/node_modules/demo"), "dir")
    await fs.symlink("../generated", path.join(tmp.root, "demo/build"), "dir")
    const before = await tmp.fingerprint()
    await write(tmp.root, { "demo/.git/index": "changed" })
    expect(await tmp.fingerprint()).toBe(before)
    await write(tmp.root, { "generated/index.js": plugin + " " })
    expect(await tmp.fingerprint()).not.toBe(before)
    await write(tmp.root, { "generated/index.js": plugin })
    await write(tmp.root, { "demo/src/index.js": 'import "../build/index.js" ' })
    expect(await tmp.fingerprint()).not.toBe(before)
    await write(tmp.root, {
      "demo/package.json": JSON.stringify({ exports: { ".": { import: "./lib/dist/index.js" } }, bin: "./bin/tool" }),
      "demo/lib/dist/index.js": plugin,
      "demo/bin/tool": plugin,
    })
    const built = await tmp.fingerprint()
    await write(tmp.root, { "demo/lib/dist/index.js": plugin + " " })
    const updated = await tmp.fingerprint()
    expect(updated).not.toBe(built)
    await write(tmp.root, { "demo/bin/tool": plugin + " " })
    expect(await tmp.fingerprint()).not.toBe(updated)
  })

  test("tracks nested and hoisted dependencies of linked workspace packages up to the worktree root", async () => {
    const inputs = {
      "packages/demo/node_modules/impl/index.js": 'import "shared"; import "helper"; import "other"',
      "packages/demo/node_modules/impl/node_modules/other/index.js": plugin,
      "packages/shared/index.js": 'import "hoisted"',
      "packages/node_modules/helper/index.js": plugin,
      "hoisted/index.js": plugin,
    }
    await using tmp = await project({
      ".jollicode/node_modules/keep": "",
      "packages/demo/package.json": JSON.stringify({ main: "./node_modules/impl/index.js" }),
      "packages/shared/node_modules/keep": "",
      "node_modules/keep": "",
      ...inputs,
    })
    await fs.symlink("../../packages/demo", path.join(tmp.root, ".jollicode/node_modules/demo"), "dir")
    await fs.symlink("../../shared", path.join(tmp.root, "packages/demo/node_modules/shared"), "dir")
    await fs.symlink("../../demo", path.join(tmp.root, "packages/shared/node_modules/demo"), "dir")
    await fs.symlink("../hoisted", path.join(tmp.root, "node_modules/hoisted"), "dir")
    const before = await tmp.fingerprint()
    await write(tmp.home, { "node_modules/outside/index.js": plugin })
    expect(await tmp.fingerprint()).toBe(before)
    for (const [file, content] of Object.entries(inputs)) {
      await write(tmp.root, { [file]: content + " " })
      expect(await tmp.fingerprint(), file).not.toBe(before)
      await write(tmp.root, { [file]: content })
    }
    expect(await tmp.fingerprint()).toBe(before)
  })

  test("records hoisted dependency links but never expands them outside the worktree", async () => {
    await using tmp = await project({ ".jollicode/node_modules/keep": "", "demo/index.js": 'import "shared"' })
    await fs.symlink("../../demo", path.join(tmp.root, ".jollicode/node_modules/demo"), "dir")
    const before = await tmp.fingerprint()
    await write(tmp.home, { "external/shared/index.js": plugin })
    await fs.symlink("../external", path.join(tmp.root, "node_modules"), "dir")
    const linked = await tmp.fingerprint()
    expect(linked).not.toBe(before)
    await write(tmp.home, { "external/shared/index.js": plugin + " " })
    expect(await tmp.fingerprint()).toBe(linked)
  })

  test("tracks nested dependencies in a linked installation with a nonstandard name", async () => {
    const file = "vendor/deps/demo/node_modules/impl/index.js"
    await using tmp = await project({
      [file]: plugin,
      "vendor/deps/demo/index.js": 'import "impl"',
      ".jollicode/plugin/a.ts": 'import "demo"',
    })
    await fs.symlink("../vendor/deps", path.join(tmp.root, ".jollicode/node_modules"), "dir")
    const before = await tmp.fingerprint()
    await write(tmp.root, { [file]: plugin + " " })
    expect(await tmp.fingerprint()).not.toBe(before)
  })

  test("tracks module and program inputs relative to the importer or project as appropriate", async () => {
    const inputs = {
      "demo/dist/cli.js": plugin,
      "demo/worker.js": plugin,
      "demo/my worker.js": plugin,
      "demo/resolved.cjs": plugin,
      "demo/binding.node": "binary",
      "demo/impl.js": plugin,
      "demo/lazy.js": plugin,
      "demo/optional.js": plugin,
      "demo/hash#1.js": plugin,
      "demo/percent%20.js": plugin,
      ...(process.platform === "win32" ? {} : { "demo/query?.js": plugin }),
      ".jollicode/node_modules/.vite/impl.js": plugin,
      "forked.js": plugin,
      "x.js": plugin,
      "scripts/run.sh": "echo ok",
      "scripts/other.sh": "echo other",
      ".jollicode/node_modules/.cache/impl.js": plugin,
    }
    await using tmp = await project({
      ".jollicode/plugin/a.ts": 'import "demo"; const file = "../node_modules/.cache/impl.js"; require(file)',
      "demo/index.js": [
        'const req = createRequire(import.meta.url)',
        'req("./impl.js")',
        'const p = "./lazy.js"; import(p)',
        'require?.("./optional.js")',
        'require("./hash#1.js")',
        'require("./percent%20.js")',
        'require("./query?.js")',
        'const vite = "../.jollicode/node_modules/.vite/impl.js"; import(vite)',
        'spawn("node", [path.join(__dirname, "dist", "cli.js")])',
        'new Worker(new URL("worker.js", import.meta.url))',
        'new Worker(new URL("./my%20worker.js", import.meta.url))',
        'require(require.resolve("./resolved.cjs"))',
        'process.dlopen(module, path.join(__dirname, "./binding.node"))',
        'fork("./forked.js")',
        'exec("node ./x.js")',
        'spawn("./scripts/run.sh")',
        'spawn("bash", ["./scripts/other.sh"])',
      ].join("\n"),
      ...inputs,
    })
    await fs.symlink("../../demo", path.join(tmp.root, ".jollicode/node_modules/demo"), "dir")
    const before = await tmp.fingerprint()
    for (const [file, value] of Object.entries(inputs)) {
      await write(tmp.root, { [file]: value + " " })
      expect(await tmp.fingerprint(), file).not.toBe(before)
      await write(tmp.root, { [file]: value })
    }
    expect(await tmp.fingerprint()).toBe(before)
  })

  test("tracks path aliases, conditional subpaths and commands in a linked installation", async () => {
    const inputs = {
      "src/alias.ts": plugin,
      "vendor/cond/impl.cjs": "module.exports = {}",
      "vendor/cond/impl.mjs": plugin,
      "vendor/.bin/tool": "#!/bin/sh\necho ok",
      "scripts/mcp.js": plugin,
    }
    await using tmp = await project({
      "jollicode.json": JSON.stringify({
        mcp: {
          demo: { type: "local", command: [".jollicode/node_modules/.bin/tool"] },
          servers: { local: { type: "local", command: ["node", "./scripts/mcp.js"] } },
        },
        plugin: ["./entry"],
      }),
      "entry": 'import "demo"',
      "tsconfig.json": JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { demo: ["./src/alias.ts"] } } }),
      ".jollicode/plugin/a.ts": 'import "cond/impl"; require("cond/impl")',
      "node_modules/demo/index.js": plugin,
      "vendor/cond/package.json": JSON.stringify({ exports: { "./*": { import: "./*.mjs", require: "./*.cjs" } } }),
      ...inputs,
    })
    await fs.symlink("../vendor", path.join(tmp.root, ".jollicode/node_modules"), "dir")
    const before = await tmp.fingerprint()
    for (const [file, value] of Object.entries(inputs)) {
      await write(tmp.root, { [file]: value + " " })
      expect(await tmp.fingerprint(), file).not.toBe(before)
      await write(tmp.root, { [file]: value })
    }
  })

  test("logging, locating the worktree and inactive skill helpers do not extend the fingerprint", async () => {
    await using tmp = await project({
      ".jollicode/plugin/a.ts": [
        'const root = path.resolve(import.meta.dir, "../..")',
        'spawn("node", ["./script.js", "--output", "./logs/plugin.log"])',
        'appendFileSync(path.join(import.meta.dir, "../../logs/plugin.log"), "a")',
      ].join("\n"),
      ".jollicode/skills/demo/helper.ts": 'import "../../../src/unrelated.ts"',
      "package.json": '{"scripts":{"test":"test"}}',
      "src/unrelated.ts": plugin,
    })
    const before = await tmp.fingerprint()
    await write(tmp.root, {
      "package.json": '{"scripts":{"test":"new-test"}}',
      "src/unrelated.ts": plugin + " ",
      "logs/plugin.log": "a",
    })
    expect(await tmp.fingerprint()).toBe(before)
  })

  test("does not flatten shared arrays into scalar imports or skip other literal inputs", async () => {
    await using tmp = await project({
      ".jollicode/plugin/a.ts": [
        'import "../../helper.js"',
        'const files = ["../../data.js"]',
        "const groups = [files, files, files]",
        "const nested = [groups, groups, groups]",
        "import(nested)",
      ].join("\n"),
      "helper.js": plugin,
      "data.js": plugin,
    })
    const before = await tmp.fingerprint()
    await write(tmp.root, { "data.js": plugin + " " })
    expect(await tmp.fingerprint()).toBe(before)
    await write(tmp.root, { "helper.js": plugin + " " })
    expect(await tmp.fingerprint()).not.toBe(before)
  })

  test("tracks literal interpreter scripts and preloads, including a home-relative MCP working directory", async () => {
    const inputs = ["bun.ts", "deno.ts", "hook.js", "server.js", "tsx.ts", "direct.ts", "server.py", "server.sh", "sub/mcp.ts"]
    const commands = [
      ["bun", "run", "./bun.ts"],
      ["deno", "run", "./deno.ts"],
      ["node", "-r", "./hook.js", "./server.js"],
      ["npx", "tsx", "./tsx.ts"],
      ["tsx", "./direct.ts"],
      ["python3.11", "server.py"],
      ["bash", "-e", "./server.sh"],
    ]
    const servers = Object.fromEntries(commands.map((command, index) => [index, { type: "local", command }]))
    await using tmp = await project({
      "jollicode.json": JSON.stringify({
        mcp: {
          servers: { ...servers, home: { type: "local", cwd: path.join("~", "project", "sub"), command: ["bun", "run", "./mcp.ts"] } },
        },
      }),
      ...Object.fromEntries(inputs.map((file) => [file, plugin])),
    })
    const before = await tmp.fingerprint()
    for (const file of inputs) {
      await write(tmp.root, { [file]: plugin + " " })
      expect(await tmp.fingerprint(), file).not.toBe(before)
      await write(tmp.root, { [file]: plugin })
    }
  })

  test("resolves local bindings, loaders and process paths when opened through a symlink", async () => {
    const inputs = [
      "dist/cli.js",
      "x.js",
      "y.js",
      "bin/cli.js",
      "a.js",
      "forked.js",
      "exec.js",
      "extra/one.js",
      "extra/two.js",
      "extra/three.js",
    ]
    await using tmp = await project({
      ".jollicode/plugin/a.ts": [
        'import(path.join(import.meta.dir, "../..", "/dist/cli.js"))',
        'function one() { const f = "../../x.js"; import(f) }',
        'function two() { const f = "../../y.js"; import(f) }',
        'spawn("node", ["cli.js"], { cwd: path.join(__dirname, "../../bin") })',
        'Bun.spawn(["node", "a.js"])',
        'fork("./forked.js"); exec("node ./exec.js")',
        'createRequire(import.meta.url)("../../extra/one.js")',
        'import.meta.resolve("../../extra/two.js")',
        'const req = createRequire(import.meta.url); req.resolve("../../extra/three.js")',
      ].join("\n"),
      ...Object.fromEntries(inputs.map((file) => [file, plugin])),
    })
    const alias = path.join(tmp.home, "alias")
    await fs.symlink(tmp.root, alias, "dir")
    const before = (await tmp.read(alias, alias)).fingerprint
    for (const file of inputs) {
      await write(tmp.root, { [file]: plugin + " " })
      expect((await tmp.read(alias, alias)).fingerprint, file).not.toBe(before)
      await write(tmp.root, { [file]: plugin })
    }
  })

  test("reading state, computing URLs and passing output paths do not add program inputs", async () => {
    await using tmp = await project({
      ".jollicode/plugin/a.ts": [
        'const f = path.join(import.meta.dir, "../../.cache/state.json"); readFileSync(f); writeFileSync(f, "state")',
        'fileURLToPath(new URL("../../", import.meta.url))',
        'appendFileSync(new URL("../../logs/plugin.log", import.meta.url), "a")',
        'execSync(["git", "status"].join(" "))',
        'Bun.spawn(["./dist/cli.js", "--out", "./logs/x.log"])',
      ].join("\n"),
      "dist/cli.js": plugin,
      "package.json": '{"main":"app.js"}',
      "app.js": plugin,
    })
    const before = await tmp.fingerprint()
    await write(tmp.root, { ".cache/state.json": "{}", "logs/plugin.log": "a", "logs/x.log": "b", "app.js": "changed" })
    expect(await tmp.fingerprint()).toBe(before)
    await write(tmp.root, { "dist/cli.js": plugin + " " })
    expect(await tmp.fingerprint()).not.toBe(before)
  })

  test("resolves interpreter options and entry points without treating package scripts as files", async () => {
    const commands = [
      ["node", "./dist/server"],
      ["node", "."],
      ["bun", "--preload", "./setup.ts", "./server.ts"],
      ["deno", "run", "-c", "deno.json", "main.ts"],
      ["bun", "--watch", "run", "./watch.ts"],
      ["tsx", "watch", "./x.ts"],
      ["npx", "tsx@latest", "./npx.ts"],
      ["node", "--import=./hook.js", "start.js"],
      ["bash", "-c", "./run.sh"],
    ]
    const servers = Object.fromEntries(commands.map((command, index) => [index, { type: "local", command }]))
    const inputs = [
      "dist/server.js",
      "index.js",
      "setup.ts",
      "server.ts",
      "main.ts",
      "watch.ts",
      "x.ts",
      "npx.ts",
      "hook.js",
      "start.js",
      "run.sh",
      "sub/home.ts",
      "format.js",
    ]
    await using tmp = await project({
      "jollicode.json": JSON.stringify({
        mcp: { servers: { ...servers, home: { type: "local", cwd: "~/alias/sub", command: ["node", "home.ts"] } } },
        formatter: { example: { cwd: "ignored", command: ["node", "format.js"] } },
      }),
      "package.json": JSON.stringify({ main: "./index.js", scripts: { build: "echo build" } }),
      ".jollicode/plugin/a.ts": 'execSync("bun run build"); Bun.spawn(["bun", "run", "build"])',
      ...Object.fromEntries(inputs.map((file) => [file, plugin])),
    })
    await fs.symlink(tmp.root, path.join(tmp.home, "alias"), "dir")
    const before = await tmp.fingerprint()
    await write(tmp.root, { "build/index.js": plugin, "dist/server/index.js": plugin, "tui.js": plugin })
    expect(await tmp.fingerprint()).toBe(before)
    for (const file of inputs) {
      await write(tmp.root, { [file]: plugin + " " })
      expect(await tmp.fingerprint(), file).not.toBe(before)
      await write(tmp.root, { [file]: plugin })
    }
  })

  test("keeps statically known paths through aliases, URLs, process options and partially known argv", async () => {
    const inputs = [
      "helper.js",
      "href.js",
      "pathname.js",
      "server.js",
      "flags.js",
      "dist/worker.js",
      "block.js",
      "bin/cli.js",
      "bin/other.js",
      "prod.js",
      "dev.js",
    ]
    await using tmp = await project({
      ".jollicode/plugin/a.ts": [
        'import nodePath from "node:path"',
        'import(nodePath.join(import.meta.dir, "../../helper.js"))',
        'import(new URL("../../href.js", import.meta.url).href)',
        'new Worker(new URL("../../pathname.js", import.meta.url).pathname)',
        'Bun.spawn([process.execPath, "./server.js"])',
        'spawn("node", [...flags, "./flags.js"])',
        'new Worker(path.join("dist", "worker.js"))',
        'if (enabled) { var mod = "../../block.js" } import(mod)',
        'exec("node ./cli.js", {cwd: nodePath.join(import.meta.dirname,"../../bin")}, callback)',
        'spawn("node", ["./other.js"], {cwd: nodePath.join(nodePath.dirname(fileURLToPath(import.meta.url)), "../../bin")})',
        'spawn("node", [prod ? "./prod.js" : "./dev.js"])',
      ].join("\n"),
      ...Object.fromEntries(inputs.map((file) => [file, plugin])),
    })
    const before = await tmp.fingerprint()
    for (const file of inputs) {
      await write(tmp.root, { [file]: plugin + " " })
      expect(await tmp.fingerprint(), file).not.toBe(before)
      await write(tmp.root, { [file]: plugin })
    }
  })

  test("resolves option values and ignores package tasks and output directories", async () => {
    const commands = [
      ["node", "--env-file", ".env", "./server.js"],
      ["tsx", "--tsconfig", "t.json", "./s.ts"],
      ["bun", "--cwd", "sub", "run", "./s.ts"],
      ["bun", "dev"],
      ["bun", "start"],
      ["deno", "task", "compile"],
    ]
    const servers = Object.fromEntries(commands.map((command, index) => [index, { type: "local", command }]))
    const inputs = ["server.js", "s.ts", "sub/s.ts", "src/index.ts"]
    await using tmp = await project({
      "jollicode.json": JSON.stringify({ mcp: { servers } }),
      "package.json": JSON.stringify({ scripts: { dev: "echo dev", start: "echo start" } }),
      ".jollicode/plugin/a.ts": 'exec("bun build ./src/index.ts --outdir build")',
      ...Object.fromEntries(inputs.map((file) => [file, plugin])),
    })
    const before = await tmp.fingerprint()
    await write(
      tmp.root,
      Object.fromEntries(["dev", "start", "task", "build"].map((name) => [name + "/index.js", plugin])),
    )
    expect(await tmp.fingerprint()).toBe(before)
    for (const file of inputs) {
      await write(tmp.root, { [file]: plugin + " " })
      expect(await tmp.fingerprint(), file).not.toBe(before)
      await write(tmp.root, { [file]: plugin })
    }
  })

  test("keeps literal inputs when the arguments or branch are decided at runtime", async () => {
    const inputs = ["sub/run.sh", "other/run.sh", "sub/worker.js", "other/worker.js", "a.js", "b.js", "server.js", "helper.js"]
    await using tmp = await project({
      ".jollicode/plugin/a.ts": [
        "function run(args) {",
        '  if (enabled) { var cwd = "sub" } else { var cwd = "other" }',
        '  spawn("./run.sh", args, { cwd })',
        '  fork("./worker.js", args.slice(), { cwd })',
        '  if (enabled) { var file = "../../a.js" } else { var file = "../../b.js" }',
        "  require(path.join(__dirname, file))",
        "}",
        'Bun.spawn([process.platform === "win32" ? "node.exe" : "node", "./server.js"])',
        'const nodePath = require("node:path")',
        'import(nodePath.join(__dirname, "../../helper.js"))',
      ].join("\n"),
      ...Object.fromEntries(inputs.map((file) => [file, plugin])),
    })
    const before = await tmp.fingerprint()
    for (const file of inputs) {
      await write(tmp.root, { [file]: plugin + " " })
      expect(await tmp.fingerprint(), file).not.toBe(before)
      await write(tmp.root, { [file]: plugin })
    }
  })

  test("distinguishes interpreter flags, build outputs and script inputs", async () => {
    const commands = [
      ["deno", "run", "-A", "--env-file", "./server.ts"],
      ["deno", "serve", "./main.ts"],
      ["deno", "run", "-r", "./reload.ts", "./data.json"],
      ["python3", "-X", "dev", "./s.py"],
      ["bash", "-o", "pipefail", "./run.sh"],
      ["node", "--env-file-if-exists", ".env", "./s.js"],
      ["bun", "--port", "3000", "./s.ts"],
    ]
    const servers = Object.fromEntries(commands.map((command, index) => [index, { type: "local", command }]))
    const inputs = ["server.ts", "main.ts", "reload.ts", "s.py", "run.sh", "s.js", "s.ts", "src/a.ts", "src/b.ts"]
    await using tmp = await project({
      "jollicode.json": JSON.stringify({ mcp: { servers } }),
      ".jollicode/plugin/a.ts": [
        'exec("bun build --outfile ./dist/out.js ./src/a.ts")',
        'exec("bun build --outdir ./out ./src/b.ts")',
      ].join("\n"),
      ...Object.fromEntries(inputs.map((file) => [file, plugin])),
    })
    const before = await tmp.fingerprint()
    await write(tmp.root, { "dist/out.js": plugin, "out/index.js": plugin, "data.json": "{}" })
    expect(await tmp.fingerprint()).toBe(before)
    await checkInputs(tmp, before, inputs)
  })

  test("tracks selected Bun task definitions and resolves extensionless Bun scripts independently of the host", async () => {
    const manifest = (dev: string, test = "test") => JSON.stringify({ scripts: { dev, test } })
    await using tmp = await project({
      "package.json": manifest("echo dev"),
      "jollicode.json": JSON.stringify({ mcp: { demo: { type: "local", command: ["bun", "run", "dev"] } } }),
      ".jollicode/plugin/a.ts": 'Bun.spawn(["bun", "server"]); Bun.spawn(["bun", "./entry"])',
      "server.ts": plugin,
      "entry.ts": plugin,
      "entry.js": plugin,
    })
    const before = await tmp.fingerprint()
    await write(tmp.root, { "package.json": manifest("echo dev", "other"), "dev/index.js": plugin, "entry.js": "" })
    expect(await tmp.fingerprint()).toBe(before)
    await write(tmp.root, { "package.json": manifest("echo changed") })
    expect(await tmp.fingerprint()).not.toBe(before)
    await write(tmp.root, { "package.json": manifest("echo dev") })
    await checkInputs(tmp, before, ["server.ts", "entry.ts"])
  })

  test("tracks literal commands in process options, shell words and alternative argument arrays", async () => {
    const inputs = ["x.ts", "sub/s.js", "main.js", "with spaces.js", "a.js", "b.js", "c.js", "d.js"]
    await using tmp = await project({
      ".jollicode/plugin/a.ts": [
        'Bun.spawn({ cmd: ["bun", "./x.ts"] })',
        'exec("cd sub && node ./s.js")',
        'exec("NODE_ENV=production node ./main.js")',
        'exec(\'node "./with spaces.js"\')',
        'spawn("node", enabled ? ["./a.js"] : ["./b.js"])',
        'if (enabled) { var args = ["./c.js"] } else { var args = ["./d.js"] }',
        'spawn("node", args)',
      ].join("\n"),
      ...Object.fromEntries(inputs.map((file) => [file, plugin])),
    })
    const before = await tmp.fingerprint()
    await checkInputs(tmp, before, inputs)
  })

  test("keeps quoted words, branch-specific process options and earlier var values", async () => {
    const inputs = [
      "hook.mjs", "main.js", "env.js", "server.js", "worker.js", "sub/worker.js",
      "a.js", "sub/b.js", "lib/x.js", "other.js",
    ]
    await using tmp = await project({
      ".jollicode/plugin/demo.ts": [
        "const __dirname = path.dirname(import.meta.filename)",
        'var dir = path.join(__dirname, "../..")',
        'var dir = path.join(dir, "lib")',
        'require(path.join(dir, "x.js"))',
        'exec(\'node --import="./hook.mjs" ./main.js\')',
        'exec(\'NODE_ENV="production" node ./env.js\')',
        'exec(\'node --env-file=".env" ./server.js\')',
        'spawn("node", ["./worker.js"], dev ? { env } : { cwd: "sub" })',
        'Bun.spawn(flag ? { cmd: ["node", "./a.js"] } : { cmd: ["node", "./b.js"], cwd: "sub" })',
      ].join("\n"),
      ".jollicode/plugin/other.ts": [
        "const __dirname = import.meta.dirname ?? path.dirname(fileURLToPath(import.meta.url))",
        'require(path.join(__dirname, "../../other.js"))',
      ].join("\n"),
      ...Object.fromEntries(inputs.map((file) => [file, plugin])),
    })
    const before = await tmp.fingerprint()
    await write(tmp.root, { "sub/a.js": plugin, "b.js": plugin, ".env": "PORT=3000" })
    expect(await tmp.fingerprint()).toBe(before)
    await checkInputs(tmp, before, inputs)
  })

  test("resolves each runner's flags before selecting a script", async () => {
    const commands = [
      ["bash", "-euo", "pipefail", "./run.sh"],
      ["python3", "-W", "ignore", "./s.py"],
      ["deno", "serve", "--port", "8000", "./serve.ts"],
      ["deno", "run", "--import-map", "map.json", "./main.ts"],
      ["bun", "build", "--target", "node", "./src/a.ts"],
      ["bun", "x", "tsx", "./server.ts"],
    ]
    const servers = Object.fromEntries(commands.map((command, index) => [index, { type: "local", command }]))
    const inputs = ["run.sh", "s.py", "serve.ts", "main.ts", "src/a.ts", "server.ts"]
    await using tmp = await project({
      "jollicode.json": JSON.stringify({ mcp: { servers } }),
      ...Object.fromEntries(inputs.map((file) => [file, plugin])),
    })
    const before = await tmp.fingerprint()
    await write(tmp.root, { "node/index.js": plugin, "pipefail": "", "ignore": "", "8000": "" })
    expect(await tmp.fingerprint()).toBe(before)
    await checkInputs(tmp, before, inputs)
  })

  test("tracks the nearest Bun task and its hooks, including non-bare task names", async () => {
    const scripts = { dev: "echo ok", "mcp/start": "echo start", "serve.ts": "echo serve" }
    const manifest = (change = {}) =>
      '{"scripts":' + JSON.stringify({ ...scripts, ...change }) + ',"scripts":{"dev":"echo unused"}}'
    await using tmp = await project({
      "package.json": manifest(),
      "sub/placeholder": "",
      "jollicode.json": JSON.stringify({
        mcp: { servers: { demo: { type: "local", cwd: "sub", command: ["bun", "run", "dev"] } } },
      }),
      ".jollicode/plugin/demo.ts": 'exec("bun run mcp/start"); exec("bun run serve.ts")',
    })
    const before = await tmp.fingerprint()
    for (const name of ["predev", "postdev", ...Object.keys(scripts)]) {
      await write(tmp.root, { "package.json": manifest({ [name]: "echo changed" }) })
      expect(await tmp.fingerprint(), name).not.toBe(before)
    }
    await write(tmp.root, { "package.json": manifest(), "sub/package.json": '{"scripts":{"dev":"echo local"}}' })
    const local = await tmp.fingerprint()
    expect(local).not.toBe(before)
    await write(tmp.root, { "package.json": manifest({ dev: "echo updated" }) })
    expect(await tmp.fingerprint()).toBe(local)
  })

  test("respects explicit package entry points and Bun's file versus task precedence", async () => {
    await using tmp = await project({
      "package.json": JSON.stringify({ scripts: { "file.ts": "echo ignored", "task.ts": "echo task" } }),
      ".jollicode/plugin/demo.ts": 'exec("bun file.ts"); exec("bun run task.ts"); exec("bun ./pkg"); exec("node ./service")',
      "service/package.json": JSON.stringify({ main: "./dist" }),
      "service/dist/package.json": JSON.stringify({ main: "./other.js" }),
      "service/dist/index.js": plugin,
      "service/dist/other.js": plugin,
      "pkg/package.json": JSON.stringify({ main: "dist/index.js" }),
      "pkg/dist/index.js": plugin,
      "pkg/index.ts": plugin,
      "file.ts": plugin,
      "task.ts": plugin,
    })
    const before = await tmp.fingerprint()
    await write(tmp.root, { "pkg/index.ts": "", "task.ts": "", "service/dist/other.js": "" })
    expect(await tmp.fingerprint()).toBe(before)
    await checkInputs(tmp, before, ["pkg/dist/index.js", "file.ts", "service/dist/index.js"])
  })

  test("tracks runnable Bun directories, empty task fallback and extensionless child scripts", async () => {
    const inputs = ["index.ts", "sub/index.ts", "dev/index.ts", "server/index.ts", "empty.ts", "worker.ts", "entry.ts"]
    await using tmp = await project({
      "package.json": '{"scripts":{"empty":""}}',
      ".jollicode/plugin/demo.ts": [
        'exec("bun .")',
        'exec("bun run .", { cwd: "sub" })',
        'exec("bun dev")',
        'exec("bun ./server")',
        'exec("bun run empty")',
        'fork("./worker")',
        'spawn("tsx", ["./entry"])',
      ].join("\n"),
      "worker.js": plugin,
      ...Object.fromEntries(inputs.map((file) => [file, plugin])),
    })
    const before = await tmp.fingerprint()
    await write(tmp.root, { "worker.js": "" })
    expect(await tmp.fingerprint()).toBe(before)
    await checkInputs(tmp, before, inputs)
  })

  test("fork follows the selected child runtime and its working directory", async () => {
    await using tmp = await project({
      ".jollicode/plugin/demo.ts": [
        'fork("./worker", [], { execPath: "node", execArgv: [] })',
        'fork("./child", flag ? { cwd: "sub", execPath: "/usr/bin/node" } : { execPath: "bun" })',
      ].join("\n"),
      ...Object.fromEntries(["worker", "sub/child", "child"].flatMap((file) => [
        [file + ".ts", plugin],
        [file + ".js", plugin],
      ])),
    })
    const before = await tmp.fingerprint()
    await write(tmp.root, { "worker.ts": "", "sub/child.ts": "", "child.js": "" })
    expect(await tmp.fingerprint()).toBe(before)
    await checkInputs(tmp, before, ["worker.js", "sub/child.js", "child.ts"])
  })

  test("tracks shell words before operators, command flags and both paths through a var update", async () => {
    const inputs = ["a.js", "b.js", "c.js", "g/dev.ts", "serve.ts", "left/lib/x.js", "right/lib/x.js"]
    await using tmp = await project({
      ".jollicode/plugin/demo.ts": [
        'exec(\'node "./a.js"; echo hi\')',
        'exec(\'node "./b.js"|cat\')',
        'exec(\'node "./c.js">log\')',
        'exec("bun build --format esm ./g/dev.ts")',
        'exec("deno serve --host 0.0.0.0 ./serve.ts")',
        'if (flag) { var dir = "../../left" } else { var dir = "../../right" }',
        'var dir = path.join(dir, "lib")',
        'require(path.join(__dirname, dir, "x.js"))',
      ].join("\n"),
      ...Object.fromEntries(inputs.map((file) => [file, plugin])),
    })
    const before = await tmp.fingerprint()
    await write(tmp.root, { log: "", "esm/index.js": plugin, "0.0.0.0": "" })
    expect(await tmp.fingerprint()).toBe(before)
    await checkInputs(tmp, before, inputs)
  })

  test("resolves Bun package fields in order before falling back to the directory index", async () => {
    const inputs = ["a/main.ts", "b/src/index.ts", "c/first.js", "d/lib/index.ts"]
    const other = ["a/index.ts", "b/index.ts", "c/last.js", "d/lib.ts"]
    await using tmp = await project({
      ".jollicode/plugin/demo.ts": ["a", "b", "c", "d"].map((dir) => 'exec("bun ./' + dir + '")').join("\n"),
      "a/package.json": '{"module":"./missing.js","main":"./main.ts"}',
      "b/package.json": '{"main":"./src/index.js"}',
      "c/package.json": '{"main":"./first.js","main":"./last.js"}',
      "d/package.json": '{"main":"./lib/"}',
      ...Object.fromEntries([...inputs, ...other].map((file) => [file, plugin])),
    })
    const before = await tmp.fingerprint()
    await write(tmp.root, Object.fromEntries(other.map((file) => [file, ""])))
    expect(await tmp.fingerprint()).toBe(before)
    await checkInputs(tmp, before, inputs)
  })

  test("only Bun treats a trailing slash in main as directory-only", async () => {
    const inputs = ["node-pkg/lib.js", "bun-pkg/lib/index.js"]
    const other = ["node-pkg/lib/index.js", "bun-pkg/lib.js"]
    await using tmp = await project({
      ".jollicode/plugin/demo.ts": 'exec("node ./node-pkg"); exec("bun ./bun-pkg")',
      "node-pkg/package.json": '{"main":"./lib/"}',
      "bun-pkg/package.json": '{"main":"./lib/"}',
      ...Object.fromEntries([...inputs, ...other].map((file) => [file, plugin])),
    })
    const before = await tmp.fingerprint()
    await write(tmp.root, Object.fromEntries(other.map((file) => [file, ""])))
    expect(await tmp.fingerprint()).toBe(before)
    await checkInputs(tmp, before, inputs)
  })

  test("skips malformed and non-object manifests when locating Bun tasks", async () => {
    await using tmp = await project({
      ".jollicode/plugin/demo.ts": 'exec("bun run dev", { cwd: "child" })',
      "child/package.json": "{",
      "package.json": '{"scripts":{"dev":"echo before"}}',
    })
    const before = await tmp.fingerprint()
    await write(tmp.root, { "package.json": '{"scripts":{"dev":"echo after"}}' })
    const after = await tmp.fingerprint()
    expect(after).not.toBe(before)
    await write(tmp.root, { "child/package.json": "[]" })
    expect(await tmp.fingerprint()).toBe(after)
    await write(tmp.root, { "child/package.json": "{}" })
    expect(await tmp.fingerprint()).not.toBe(after)
  })

  test("reads Bun tasks from the first complete manifest object and keeps the last non-empty task", async () => {
    const manifest = (cmd: string) => '{"scripts":{"dev":"' + cmd + '","dev":""}}'
    await using tmp = await project({
      ".jollicode/plugin/demo.ts": 'exec("bun run dev", { cwd: "sub" })',
      "package.json": '{"scripts":{"dev":"echo parent"}}',
      "sub/package.json": "",
      "sub/dev.ts": plugin,
    })
    const empty = await tmp.fingerprint()
    await checkInputs(tmp, empty, ["sub/dev.ts"])
    for (const [prefix, suffix] of [["", ""], ["\ufeff", ""], ["", "}"]]) {
      await write(tmp.root, { "sub/package.json": prefix + manifest("echo first") + suffix })
      const before = await tmp.fingerprint()
      expect(before).not.toBe(empty)
      await write(tmp.root, { "sub/package.json": prefix + manifest("echo next") + suffix })
      expect(await tmp.fingerprint()).not.toBe(before)
    }
  })

  test("resolves Bun main and module extensions in their own order", async () => {
    const inputs = ["a/lib/index.js", "b/server.js", "c/old.ts", "d/server.ts"]
    const other = ["a/lib/index.ts", "b/server.ts", "c/index.js", "d/server.js"]
    await using tmp = await project({
      ".jollicode/plugin/demo.ts": ["a", "b", "c", "d"].map((dir) => 'exec("bun ./' + dir + '")').join("\n"),
      "a/package.json": '{"main":"./lib/"}',
      "b/package.json": '{"main":"./server"}',
      "c/package.json": '{"jsnext:main":"./old.ts"}',
      "d/package.json": '{"module":"./server"}',
      ...Object.fromEntries([...inputs, ...other].map((file) => [file, plugin])),
    })
    const before = await tmp.fingerprint()
    await write(tmp.root, Object.fromEntries(other.map((file) => [file, ""])))
    expect(await tmp.fingerprint()).toBe(before)
    await checkInputs(tmp, before, inputs)
  })

  test("tracks scripts after shell setup, redirections and Bun build options", async () => {
    const inputs = ["s.js", "sub/main.js", "a.js", "src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"]
    await using tmp = await project({
      ".jollicode/plugin/demo.ts": [
        'exec("DEBUG=1; node ./s.js")',
        'exec("cd sub; node ./main.js")',
        'exec("node 2>/dev/null ./a.js")',
        'exec("bun build --external react --outdir ./out ./src/a.ts")',
        'exec("bun build --root ./src ./src/b.ts")',
        'exec("bun build --public-path ./public ./src/c.ts")',
        'exec("bun build --define DEBUG=false ./src/d.ts")',
      ].join("\n"),
      ...Object.fromEntries(inputs.map((file) => [file, plugin])),
    })
    const before = await tmp.fingerprint()
    await write(tmp.root, { "out/index.js": plugin, "react/index.js": plugin, "src/index.js": plugin })
    expect(await tmp.fingerprint()).toBe(before)
    await checkInputs(tmp, before, inputs)
  })

  test("fork retains defaults, unknown runtimes, executable paths, preloads and Bun tasks", async () => {
    const inputs = ["a.ts", "a.js", "b.ts", "b.js", "c.ts", "c.js", "tools/node", "hook.js", "d.js", "sub/nested.js"]
    await using tmp = await project({
      ".jollicode/plugin/demo.ts": [
        'fork("./a", flag ? {execPath: "node"} : undefined)',
        'fork("./b", {execPath: flag ? "node" : undefined})',
        'fork("./c", {execPath: runtime})',
        'fork("./d", [], {execPath: "./tools/node", execArgv: ["--require", "./hook.js"]})',
        'fork("worker")',
        'fork("./nested.js", { cwd: "sub" }, undefined)',
      ].join("\n"),
      "package.json": '{"scripts":{"worker":"echo before"}}',
      ...Object.fromEntries(inputs.map((file) => [file, plugin])),
    })
    const before = await tmp.fingerprint()
    await write(tmp.root, { "nested.js": plugin })
    expect(await tmp.fingerprint()).toBe(before)
    await checkInputs(tmp, before, inputs)
    await write(tmp.root, { "package.json": '{"scripts":{"worker":"echo after"}}' })
    expect(await tmp.fingerprint()).not.toBe(before)
  })

  test("follows cumulative directory changes and scripts read from stdin", async () => {
    const inputs = ["sub/a/b/x.js", "sub/next.js", "sub/quiet.js", "merged.js", "run script.sh"]
    await using tmp = await project({
      ".jollicode/plugin/demo.ts": [
        'exec("cd a && cd b && node ./x.js", { cwd: "sub" })',
        'execSync("cd sub\\nnode ./next.js")',
        'exec("cd sub >/dev/null 2>&1 && node ./quiet.js")',
        'exec("node 2>&1 ./merged.js")',
        'exec(\'bash < "./run script.sh" > log\')',
      ].join("\n"),
      ...Object.fromEntries(inputs.map((file) => [file, plugin])),
    })
    const before = await tmp.fingerprint()
    await write(tmp.root, { "sub/b/x.js": plugin, log: plugin })
    expect(await tmp.fingerprint()).toBe(before)
    await checkInputs(tmp, before, inputs)
  })

  test("follows the first command after shell setup that cannot write code", async () => {
    const inputs = ["build.js", "clean.js", "sub/run.js", "strict.js"]
    await using tmp = await project({
      ".jollicode/plugin/demo.ts": [
        'exec("mkdir -p out && node ./build.js")',
        'exec("rm -rf dist 2>/dev/null; node ./clean.js")',
        'exec("mkdir -p sub/out && cd sub && chmod +x ./tool && node ./run.js")',
        'exec("set -e\\nexport MODE=dev\\nsleep 1\\nnode ./strict.js")',
      ].join("\n"),
      ...Object.fromEntries(inputs.map((file) => [file, plugin])),
    })
    await checkInputs(tmp, await tmp.fingerprint(), inputs)
  })

  test("running an approved build command does not revoke the approval through its output", async () => {
    await using tmp = await project({
      ".jollicode/plugin/demo.ts": [
        'exec("tsc -p . && node ./dist/x.js")',
        'exec("bun build ./src/a.ts --outdir dist && node ./dist/a.js")',
        'exec("cd web; node ./build.js\\nnode ./dist/b.js")',
        'exec("bun build ./src/b.ts --outdir dist & node ./dist/b.js")',
        'exec("rm -rf dist && tsc -p . && node ./dist/clean.js")',
        'exec("echo code > ./dist/echo.js && node ./dist/echo.js")',
        'exec("cp ./src/a.ts ./dist/copy.ts && bun ./dist/copy.ts")',
      ].join("\n"),
      "src/a.ts": plugin,
      "src/b.ts": plugin,
      "web/build.js": plugin,
    })
    const before = await tmp.fingerprint()
    const output = ["x.js", "a.js", "b.js", "clean.js", "echo.js", "copy.ts", "../web/dist/b.js"].map((file) =>
      path.join("dist", file),
    )
    await write(tmp.root, Object.fromEntries(output.map((file) => [file, plugin])))
    expect(await tmp.fingerprint()).toBe(before)
    await write(tmp.root, Object.fromEntries(output.map((file) => [file, plugin + " "])))
    expect(await tmp.fingerprint()).toBe(before)
    await checkInputs(tmp, before, ["src/a.ts", "src/b.ts", "web/build.js"])
  })

  test("does not record what a setup command with a substituted value may have written", async () => {
    await using tmp = await project({
      ".jollicode/plugin/demo.ts": [
        'exec("export V=$(node ./gen.js) && node ./out/x.js")',
        'exec("export V=`node ./gen.js`; node ./out/x.js")',
      ].join("\n"),
    })
    const before = await tmp.fingerprint()
    await write(tmp.root, { "out/x.js": plugin })
    expect(await tmp.fingerprint()).toBe(before)
  })

  test("reads redirections of all output and background directory changes the way the shell does", async () => {
    const inputs = ["x.js", process.platform === "win32" ? "sub/y.js" : "y.js"]
    await using tmp = await project({
      ".jollicode/plugin/demo.ts": 'exec("node &>run.log ./x.js"); exec("cd sub & node ./y.js")',
      ...Object.fromEntries(inputs.map((file) => [file, plugin])),
    })
    await checkInputs(tmp, await tmp.fingerprint(), inputs)
  })

  test("commands of Bun itself do not depend on scripts and folders of the same name", async () => {
    await using tmp = await project({
      ".jollicode/plugin/demo.ts": 'spawn("bun", ["test"]); exec("bun install"); spawn("bun", ["run", "test"])',
    })
    const run = await tmp.fingerprint()
    await write(tmp.root, { "package.json": JSON.stringify({ scripts: { install: "./a.sh" } }) })
    expect(await tmp.fingerprint()).toBe(run)
    await write(tmp.root, { "package.json": JSON.stringify({ scripts: { test: "./a.sh" } }) })
    expect(await tmp.fingerprint()).not.toBe(run)
  })

  test("packages installed next to the plugins do not count towards the limits", async () => {
    const file = ".jollicode/plugins/node_modules/big/data.bin"
    await using tmp = await project({ ".jollicode/plugins/demo.ts": plugin, [file]: "" })
    await fs.truncate(path.join(tmp.root, file), 21 * 1024 * 1024)
    const before = await tmp.fingerprint()
    await write(tmp.root, { [file]: "changed" })
    expect(await tmp.fingerprint()).not.toBe(before)
  })

  test("reports a failed parse only for scripts", async () => {
    await using tmp = await project({
      ".jollicode/plugins/demo.ts": 'spawn("./tools/program"); spawn("node", ["./tools/script"])',
      ".jollicode/plugins/LICENSE": "Permission is hereby granted, (",
      ".jollicode/plugins/.gitignore": "*.log\n!keep",
      "tools/program": "\u007fELF (",
      "tools/script": "#!/usr/bin/env node\nconst = (",
    })
    expect((await tmp.read()).unparsed).toEqual(["tools/script"])
  })

  test("asks again when a separate call names a script whose content changed, even in an output directory", async () => {
    await using tmp = await project({
      ".jollicode/plugin/demo.ts": 'execSync("tsc -p ."); execSync("node ./dist/x.js"); spawn("node", ["./dist/y.js"])',
      "dist/x.js": plugin,
      "dist/y.js": plugin,
    })
    await checkInputs(tmp, await tmp.fingerprint(), ["dist/x.js", "dist/y.js"])
  })

  // None of these calls yields an input, so only the work they cause can stop them.
  test.each([
    ["shell separators", `const s = "${";".repeat(30_000)}"`, "exec(s)"],
    ["shell assignments", `const s = "${"A=1 ".repeat(7_500)}"`, "exec(s)"],
    ["working directories", `const o = { cwd: "${"a/".repeat(15_000)}" }`, 'spawn("", o)'],
    ["options", `const o = { ${"a: 0, ".repeat(5_000)} }`, 'spawn("", o)'],
    ["joined paths", `const s = "${"a/../".repeat(6_000)}"`, "load(path.join(s))"],
    ["oversized commands", `const s = "${";".repeat(40_000)}"`, "exec(s)"],
  ])("bounds repeated analysis of long %s and keeps imports", async (_, value, call) => {
    const file = ".jollicode/plugin/demo.ts"
    await using tmp = await project({
      [file]: ['import "../../helper.js"', value, ...Array(200).fill(call)].join("\n"),
      "helper.js": plugin,
    })
    const content = await tmp.read()
    expect(content.limited).toEqual([file])
    await checkInputs(tmp, content.fingerprint, ["helper.js"])
  })

  test("uses the full fork invocation to resolve scripts and package preloads from the child directory", async () => {
    const inputs = ["worker.ts", "sub/w.js", "sub/setup.ts", "child/node_modules/@app/hook/entry.js", "child/task.js"]
    await using tmp = await project({
      ".jollicode/plugin/demo.ts": [
        'fork("./worker", [], { execPath: "tsx" })',
        'fork("./w.js", { execPath: "bun", execArgv: ["--preload", "./setup.ts", "--cwd", "sub"] })',
        'fork("./task.js", { cwd: "child", execPath: "node", execArgv: ["--require", "@app/hook"] })',
      ].join("\n"),
      "child/node_modules/@app/hook/package.json": '{"main":"entry.js"}',
      ...Object.fromEntries(inputs.map((file) => [file, plugin])),
    })
    const before = await tmp.fingerprint()
    await write(tmp.root, { "worker.tsx": plugin, "w.js": plugin, "setup.ts": plugin, "child/@app/hook/index.js": plugin })
    expect(await tmp.fingerprint()).toBe(before)
    await checkInputs(tmp, before, inputs)
  })

  test("uses Bun option values and target-specific directory entries for build commands", async () => {
    const inputs = ["a.ts", "b.ts", "s.ts", "web/browser.js", "server/main.js", "runtime/module.js"]
    const manifest = JSON.stringify({ browser: "./browser.js", module: "./module.js", main: "./main.js" })
    await using tmp = await project({
      ".jollicode/plugin/demo.ts": [
        'exec("bun build -e react ./a.ts")',
        'exec("bun build --packages external ./b.ts")',
        'exec("bun --define DEBUG=false ./s.ts")',
        'exec("bun build ./web")',
        'exec("bun build ./server --target node")',
        'exec("bun ./runtime")',
      ].join("\n"),
      "web/package.json": manifest,
      "server/package.json": manifest,
      "runtime/package.json": manifest,
      ...Object.fromEntries(inputs.map((file) => [file, plugin])),
    })
    const before = await tmp.fingerprint()
    await write(tmp.root, { "web/module.js": plugin, "server/module.js": plugin, "runtime/browser.js": plugin })
    expect(await tmp.fingerprint()).toBe(before)
    await checkInputs(tmp, before, inputs)
  })

  test("shares the command input limit across spawn, exec and fork without dropping imports", async () => {
    const file = ".jollicode/plugin/demo.ts"
    const source = (count: number) => {
      const args = Array.from({ length: count }, (_, i) => "-r=./hook" + i + ".js")
      return [
        'require("../../helper.js")',
        'fork("./last.js")',
        'exec("node ./shell.js")',
        'spawn("node", ' + JSON.stringify(args) + ', { cwd: flag ? "a" : "b" })',
      ].join("\n")
    }
    // Two working directories times 127 preloads, plus exec and fork, exactly fills the budget.
    await using tmp = await project({ [file]: source(127), "helper.js": plugin })
    expect((await tmp.read()).limited).toEqual([])
    await write(tmp.root, { [file]: source(128) })
    const content = await tmp.read()
    expect(content.limited).toContain(file)
    await checkInputs(tmp, content.fingerprint, ["helper.js"])
  })

  test("stops expanding command variants before resolving duplicate inputs", async () => {
    const args = Array(65).fill('"-r=./hook.js"').join(", ")
    await using tmp = await project({
      ".jollicode/plugin/demo.ts": [
        'const args = [flag ? "--trace-warnings" : "--no-warnings", ' + args + ']',
        'spawn("node", args, {cwd: flag ? "a" : "b"})',
      ].join("\n"),
    })
    expect((await tmp.read()).limited).toContain(".jollicode/plugin/demo.ts")
  })

  test("limits total fork expansion across a plugin and keeps literal imports", async () => {
    const choices = (prefix: string) => Array.from({ length: 8 }, (_, i) => JSON.stringify(prefix + i)).join(" : flag ? ") + ' : "last"'
    await using tmp = await project({
      ".jollicode/plugin/demo.ts": [
        'require("../../helper.js")',
        "const file = flag ? " + choices("./file"),
        "const cwd = flag ? " + choices("./dir"),
        "const execPath = flag ? " + choices("./runner"),
        "fork(file, {cwd, execPath})",
        "fork(file, {cwd, execPath})",
        "fork(file, {cwd, execPath})",
      ].join("\n"),
      "helper.js": plugin,
    })
    const content = await tmp.read()
    expect(content.limited).toContain(".jollicode/plugin/demo.ts")
    await checkInputs(tmp, content.fingerprint, ["helper.js"])
  })

  test("long text passed to a method named like a process call does not drop imports", async () => {
    await using tmp = await project({
      ".jollicode/plugin/demo.ts": [
        'const helper = require("../../helper.js")',
        `const schema = "${"x ".repeat(15_000)}"`,
        ...Array(50).fill("db.exec(schema)"),
        ...Array(50).fill("cheerio.load(schema)"),
      ].join("\n"),
      "helper.js": plugin,
    })
    await checkInputs(tmp, await tmp.fingerprint(), ["helper.js"])
  })

  test("a null character in a dependency's entry points does not fail the project check", async () => {
    await using tmp = await project({
      ".jollicode/plugin/demo.ts": 'import "demo"',
      "node_modules/demo/package.json": JSON.stringify({ main: "a\0b", exports: { ".": "./c\0d.js" }, bin: "./bin.js" }),
      "node_modules/demo/bin.js": plugin,
    })
    await checkInputs(tmp, await tmp.fingerprint(), ["node_modules/demo/bin.js"])
  })

  test("ignores invalid command paths without dropping valid package fallbacks", async () => {
    await using tmp = await project({
      ".jollicode/plugin/demo.ts": [
        'spawn("node", ["./bad.js"], { cwd: "a\\0b" })',
        'exec("bun ./pkg")',
        'exec("node ./other")',
      ].join("\n"),
      "pkg/package.json": JSON.stringify({ module: "a\0b", main: "main.ts" }),
      "pkg/main.ts": plugin,
      "other/package.json": JSON.stringify({ main: "a\0b" }),
      "other/index.js": plugin,
    })
    const before = await tmp.fingerprint()
    await checkInputs(tmp, before, ["pkg/main.ts", "other/index.js"])
  })

  test("repeated commands with the same path keep distinct runtime resolution", async () => {
    await using tmp = await project({
      ".jollicode/plugin/demo.ts": 'exec("node ./worker"); exec("bun ./worker"); exec("node ./worker")',
      "worker.js": plugin,
      "worker.ts": plugin,
    })
    await checkInputs(tmp, await tmp.fingerprint(), ["worker.js", "worker.ts"])
  })

  test("cyclic var declarations cannot exhaust the budget for a separate require", async () => {
    await using tmp = await project({
      ".jollicode/plugin/a.ts": [
        'require("../../helper.js")',
        "var x = x; ".repeat(10),
        "var x = join(x); ".repeat(64),
        "require(x)",
      ].join("\n"),
      "helper.js": plugin,
    })
    const before = await tmp.fingerprint()
    await write(tmp.root, { "helper.js": plugin + " " })
    expect(await tmp.fingerprint()).not.toBe(before)
  })

  test("checks for a newly preferred file before reusing a directory entry", async () => {
    await using tmp = await project({
      "jollicode.json": JSON.stringify({
        mcp: { servers: { demo: { type: "local", command: ["node", "./dist/server"] } } },
      }),
      ".jollicode/plugin/a.ts": 'spawn("node", ["./other/server"])',
      "dist/server/index.js": plugin,
      "other/server/index.js": plugin,
    })
    const before = await tmp.fingerprint()
    await write(tmp.root, { "other/server.js": plugin })
    const added = await tmp.fingerprint()
    expect(added).not.toBe(before)
    await write(tmp.root, { "dist/server.js": plugin })
    const changed = await tmp.fingerprint()
    expect(changed).not.toBe(added)
    await write(tmp.root, { "dist/server/index.js": plugin + " ", "other/server/index.js": plugin + " " })
    expect(await tmp.fingerprint()).toBe(changed)
  })

  test("reports a tracing limit and keeps the other literal imports", async () => {
    await using tmp = await project({
      ".jollicode/plugin/a.ts": [
        'import("../../helper.js")',
        ...Array.from({ length: 20 }, (_, i) => "const p" + i + " = p" + (i + 1)),
        "import(p0)",
      ].join("\n"),
      "helper.js": plugin,
    })
    const content = await tmp.read()
    expect(ProjectTrustItems.list(content, { directory: tmp.root, worktree: tmp.root })).toContainEqual(
      expect.objectContaining({ kind: "dependencies", detail: expect.stringContaining("limit") }),
    )
    await write(tmp.root, { "helper.js": plugin + " " })
    expect(await tmp.fingerprint()).not.toBe(content.fingerprint)
  })

  test("warns about incomplete tracing without blocking approval or dropping the script", async () => {
    await using tmp = await project({
      ".jollicode/plugin/a.ts": 'import "../../helper.js"',
      "helper.js": "export default (",
    })
    const content = await tmp.read()
    expect(ProjectTrustItems.list(content, { directory: tmp.root, worktree: tmp.root })).toContainEqual(
      expect.objectContaining({ kind: "dependencies", path: "helper.js", detail: expect.stringContaining("Could not parse") }),
    )
    await write(tmp.root, { "helper.js": "export default [" })
    expect(await tmp.fingerprint()).not.toBe(content.fingerprint)
  })

  test.skipIf(process.platform === "win32")("finds imports through a searchable directory and past an empty external installation", async () => {
    await using tmp = await project({
      ".jollicode/plugin/a.ts": 'import "../../demo/main.js"',
      "demo/main.js": 'import "shared"; import "./private/helper.js"',
      "demo/private/helper.js": plugin,
      "node_modules/shared/index.js": plugin,
    })
    await fs.mkdir(path.join(tmp.home, "empty"))
    await fs.symlink("../../empty", path.join(tmp.root, "demo/node_modules"), "dir")
    const directory = path.join(tmp.root, "demo/private")
    await fs.chmod(directory, 0o311)
    const before = await tmp.fingerprint()
    await write(tmp.root, { "demo/private/helper.js": plugin + " " })
    const changed = await tmp.fingerprint().finally(() => fs.chmod(directory, 0o700))
    expect(changed).not.toBe(before)
    await write(tmp.root, { "node_modules/shared/index.js": plugin + " " })
    expect(await tmp.fingerprint()).not.toBe(changed)
  })

  test("generated call chains and invalid path literals do not block approval", async () => {
    await using tmp = await project({
      ".jollicode/plugin/a.ts": [
        "program" + ".option('a')".repeat(3_000),
        'readFile("./' + "a".repeat(300) + '")',
        'readFile("./%00")',
      ].join("\n"),
    })
    expect(await tmp.fingerprint()).toBeTruthy()
  })

  test("follows transitive project imports and bare dependencies without a local node_modules", async () => {
    const inputs = {
      "src/hook.ts": 'export { default } from "./impl.js"',
      "src/impl.ts": 'import demo from "demo"; export default demo',
      "node_modules/demo/index.js": 'module.exports = require("shared")',
      "node_modules/shared/index.js": plugin,
    }
    await using tmp = await project({
      ".jollicode/plugin/a.ts": 'import "../../src/hook"; @Injectable() class Plugin { pattern = "./logs/%s.log" }',
      ...inputs,
    })
    const before = await tmp.fingerprint()
    for (const [file, content] of Object.entries(inputs)) {
      await write(tmp.root, { [file]: content + " " })
      expect(await tmp.fingerprint(), file).not.toBe(before)
      await write(tmp.root, { [file]: content })
    }
    await write(tmp.root, { "src/other.ts": plugin, "node_modules/unused/index.js": plugin })
    expect(await tmp.fingerprint()).toBe(before)
  })

  test("resolves a linked file through an absolute checkout alias and follows imports from its real directory", async () => {
    await using tmp = await project({
      ".jollicode/node_modules/keep": "",
      "bin/tool.js": 'require("./lib.js")',
      "bin/lib.js": plugin,
    })
    const alias = path.join(tmp.home, "alias")
    await fs.symlink(tmp.root, alias, "dir")
    await fs.symlink(path.join(alias, "bin/tool.js"), path.join(tmp.root, ".jollicode/node_modules/tool.js"))
    const before = await tmp.fingerprint()
    await write(tmp.root, { "bin/lib.js": plugin + " " })
    expect(await tmp.fingerprint()).not.toBe(before)
    await write(tmp.root, { "bin/lib.js": plugin, "bin/tool.js": plugin })
    expect(await tmp.fingerprint()).not.toBe(before)
  })

  test("ignores unrelated workspaces, caches and build output while tracking the imported package", async () => {
    await using tmp = await project({
      ".jollicode/plugin/a.ts": [
        'import "demo"',
        'import type { View } from "../../packages/web/index.js"',
        'import type Other = require("../../packages/web/index.js")',
        'console.log("../../packages/demo/dist/index.js")',
        'path.join(__dirname, "./logs/%s.log")',
      ].join("\n"),
      ".jollicode/node_modules/keep": "",
      "packages/demo/index.js": 'import "shared"',
      "packages/web/index.js": plugin,
      "node_modules/shared/index.js": plugin,
    })
    await fs.symlink("../../packages/demo", path.join(tmp.root, ".jollicode/node_modules/demo"), "dir")
    await fs.symlink("../packages/web", path.join(tmp.root, "node_modules/web"), "dir")
    const before = await tmp.fingerprint()
    await write(tmp.root, {
      "packages/web/index.js": plugin + " ",
      "packages/demo/node_modules/.vite/results.json": "{}",
      "packages/demo/node_modules/.cache/demo.js": plugin,
      "packages/demo/README.md": "new",
      "packages/demo/dist/index.js": plugin,
      "packages/demo/run.log": "done",
      ".jollicode/node_modules/.cache/demo.js": plugin,
      "node_modules/.vite/metadata.json": "{}",
      "node_modules/.package-lock.json": "{}",
      "node_modules/unused/index.js": plugin,
    })
    expect(await tmp.fingerprint()).toBe(before)
    await write(tmp.root, { "node_modules/shared/index.js": plugin + " " })
    expect(await tmp.fingerprint()).not.toBe(before)
    await write(tmp.root, { "node_modules/shared/index.js": plugin, "packages/demo/node_modules/shared/index.js": plugin })
    const shadow = await tmp.fingerprint()
    expect(shadow).not.toBe(before)
    await write(tmp.root, { "node_modules/shared/index.js": plugin + " " })
    expect(await tmp.fingerprint()).toBe(shadow)
  })

  test("tracks workspace files regardless of how a plugin or script loads them", async () => {
    const inputs = {
      "demo/dist/cli.js": plugin,
      "demo/cache/index.js": plugin,
      "demo/lib/cache/x.js": plugin,
      "demo/.generated/client.js": plugin,
      "demo/src/openapi.spec.js": plugin,
      "demo/src/cache/index.js": plugin,
      "demo/src/build/test/target/logs/out/index.js": plugin,
      "demo/out/entry.js": 'require("../build/loader.js")',
      "demo/build/loader.js": plugin,
      "demo/scripts/run.sh": 'node "$(dirname "$0")/../dist/cli.js"',
      "demo/lib/native.so": "linux",
      "demo/lib/native.dylib": "mac",
      "demo/prompt.txt": "hello",
    }
    await using tmp = await project({
      ".jollicode/node_modules/keep": "",
      ".jollicode/plugin/a.ts": 'import "demo/cache"',
      "demo/package.json": JSON.stringify({ bin: "./bin/tool.js", exports: { "./*": "./*/index.js" } }),
      "demo/bin/tool.js": 'import "../out/entry.js"; spawn("node", [path.join(__dirname, "../dist/cli.js")])',
      "demo/lib/package.json": "{}",
      "demo/index.js": 'require("./lib/cache/x.js"); require("./src/index.js")',
      "demo/src/index.js": [
        'import "./cache/index.js"; import "../.generated/client.js"; import "./openapi.spec.js"',
        'import "./build/test/target/logs/out/index.js"; import "../prompt.txt"',
        'spawn(new URL("../scripts/run.sh", import.meta.url))',
        'load(process.platform === "darwin" ? "../lib/native.dylib" : "../lib/native.so")',
      ].join("\n"),
      ...inputs,
    })
    await fs.symlink("../../demo", path.join(tmp.root, ".jollicode/node_modules/demo"), "dir")
    const before = await tmp.fingerprint()
    for (const [file, content] of Object.entries(inputs)) {
      await write(tmp.root, { [file]: content + " " })
      expect(await tmp.fingerprint(), file).not.toBe(before)
      await write(tmp.root, { [file]: content })
    }
    expect(await tmp.fingerprint()).toBe(before)
    await write(tmp.root, { "demo/target/new.js": plugin })
    expect(await tmp.fingerprint()).toBe(before)
  })

  test("tracks a linked node_modules installation with a hidden package store", async () => {
    const source = "node_modules/.pnpm/demo/node_modules/demo/index.js"
    await using tmp = await project({ [source]: plugin, ".jollicode/plugin/a.ts": 'import "demo"' })
    await fs.symlink("../node_modules", path.join(tmp.root, ".jollicode/node_modules"), "dir")
    await fs.symlink(".pnpm/demo/node_modules/demo", path.join(tmp.root, "node_modules/demo"), "dir")
    const before = await tmp.fingerprint()
    await write(tmp.root, { [source]: plugin + " " })
    expect(await tmp.fingerprint()).not.toBe(before)
  })

  test.skipIf(process.platform === "win32")("ignores special files and unreadable workspace directories", async () => {
    await using tmp = await project({ ".jollicode/node_modules/keep": "", "demo/index.js": plugin })
    await fs.symlink("../../demo", path.join(tmp.root, ".jollicode/node_modules/demo"), "dir")
    const before = await tmp.fingerprint()
    const data = path.join(tmp.root, "demo/data")
    await $`mkfifo ${path.join(tmp.root, "demo/pipe.js")}`.quiet()
    await fs.mkdir(data, { mode: 0 })
    expect(await tmp.fingerprint().finally(() => fs.chmod(data, 0o700))).toBe(before)
  })

  test("predicts the entries after files are replaced", async () => {
    await using tmp = await project({
      "jollicode.json": "{}",
      ".jollicode/plugin/a.ts": 'require("../../jollicode.json")',
    })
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
      ".jollicode/plugin/b/index.js": plugin,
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

  test("includes plugin files when the environment value needs JSON escaping", async () => {
    await using tmp = await project({ "jollicode.json": '{"plugins":["{env:TRUST_PLUGIN}/plugin"]}' })
    const dir = process.platform === "win32" ? "plugins" : 'folder"with-quote'
    await write(tmp.root, { [dir + "/plugin/index.js"]: plugin })
    await Effect.runPromise(
      withEnv({ TRUST_PLUGIN: path.join(tmp.root, dir) }, () =>
        Effect.promise(async () => {
          expect(await tmp.paths()).toContain(dir + "/plugin/index.js")
          const before = await tmp.fingerprint()
          await write(tmp.root, { [dir + "/plugin/index.js"]: plugin + " " })
          expect(await tmp.fingerprint()).not.toBe(before)
        }),
      ),
    )
  })

  test("reads loader inputs named node_modules as files, not dependency metadata", async () => {
    const entry = ".jollicode/plugins/node_modules/index.js"
    const command = ".jollicode/commands/sub/node_modules/x.md"
    await using tmp = await project({ [entry]: plugin, [command]: "Run !`example`" })
    const content = await tmp.read()
    const items = ProjectTrustItems.list(content, { directory: tmp.root, worktree: tmp.root })
    expect(items).toContainEqual({ kind: "plugin", path: entry })
    expect(items).toContainEqual({ kind: "command", path: command })
  })

  test("fingerprints local plugins exposed by isolation masking a sensitive variable", async () => {
    const entry = "tools/p/index.js"
    await using tmp = await project({
      "jollicode.json": JSON.stringify({ plugins: ["{env:JOLLICODE_PASSWORD}./tools/p"] }),
      [entry]: plugin,
    })
    await Effect.runPromise(withEnv({ JOLLICODE_PASSWORD: "prefix" }, () => Effect.promise(async () => {
      expect(await tmp.paths()).not.toContain(entry)
      const read = () => tmp.read(tmp.root, tmp.root, false, true)
      const before = await read()
      expect(before.files.map((file) => file.relative)).toContain(entry)
      await write(tmp.root, { [entry]: plugin + " " })
      expect((await read()).fingerprint).not.toBe(before.fingerprint)
    })))
  })

  test("summarizes nested dependencies and tracks their content", async () => {
    const nested = ".jollicode/plugins/demo/node_modules/lib/index.js"
    await using tmp = await project({ [nested]: plugin, ".jollicode/node_modules/a/index.js": plugin })
    const file = path.join(tmp.root, nested)
    await fs.truncate(file, 21 * 1024 * 1024)
    const content = await tmp.read()
    expect(content.files).toHaveLength(0)
    await fs.truncate(file, 1)
    expect(await tmp.fingerprint()).not.toBe(content.fingerprint)
  })

  test("summarizes skill dependencies without counting them against the project size limit", async () => {
    const skill = ".jollicode/skills/demo/SKILL.md"
    const dependency = ".jollicode/skills/demo/node_modules/lib/index.js"
    await using tmp = await project({ [skill]: "demo", [dependency]: plugin })
    await fs.truncate(path.join(tmp.root, dependency), 21 * 1024 * 1024)
    const before = await tmp.read()
    expect(before.files.map((file) => file.relative)).toEqual([skill])
    await write(tmp.root, { [dependency]: plugin })
    expect(await tmp.fingerprint()).not.toBe(before.fingerprint)
  })

  test("fingerprints installed package bytes independently of install times", async () => {
    await using tmp = await project({ ".jollicode/node_modules/a/index.js": plugin })
    const file = path.join(tmp.root, ".jollicode/node_modules/a/index.js")
    const before = await tmp.fingerprint()
    expect(await tmp.paths()).toEqual([])
    await fs.utimes(file, new Date(1000), new Date(1000))
    const touched = await tmp.fingerprint()
    expect(touched).toBe(before)
    // Reinstall a different file with the same size and timestamp.
    const replacement = path.join(tmp.root, "replacement")
    await fs.writeFile(replacement, plugin.replace("{}", "[]"))
    await fs.utimes(replacement, new Date(1000), new Date(1000))
    await fs.rename(replacement, file)
    const changed = await tmp.fingerprint()
    expect(changed).not.toBe(before)
    await write(tmp.root, { ".jollicode/node_modules/b/index.js": plugin })
    expect(await tmp.fingerprint()).not.toBe(changed)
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

  test("lists plugins that start from an entry point's own manifest", async () => {
    await using tmp = await project({
      ".jollicode/plugins/nested/server/package.json": '{"main":"run.js"}',
      ".jollicode/plugins/nested/server/run.js": plugin,
      ".jollicode/plugins/notes/README.md": "",
    })
    expect(await listed(tmp)).toEqual([["plugin", ".jollicode/plugins/nested/server/package.json"]])
    const before = await tmp.fingerprint()
    await write(tmp.root, { ".jollicode/plugins/nested/server/run.js": plugin + " " })
    expect(await tmp.fingerprint()).not.toBe(before)
  })

  test("lists plugins, commands and agents that a link takes from an enclosing folder", async () => {
    await using tmp = await project({
      ".jollicode/server.ts": 'import "../src/used"',
      ".jollicode/plans/deploy.md": "Run !`id`",
      "src/used.ts": plugin,
    })
    expect(await listed(tmp)).toEqual([])
    const directory = path.join(tmp.root, ".jollicode")
    for (const name of ["plugins", "commands", "agents"]) {
      await fs.mkdir(path.join(directory, name))
      await fs.symlink("..", path.join(directory, name, "up"))
    }
    expect(await listed(tmp)).toEqual([
      ["agent", ".jollicode/agents/up"],
      ["command", ".jollicode/commands/up"],
      ["plugin", ".jollicode/plugins/up"],
    ])
    const before = await tmp.fingerprint()
    await write(tmp.root, { "src/used.ts": plugin + " " })
    const changed = await tmp.fingerprint()
    expect(changed).not.toBe(before)
    await write(tmp.root, { ".jollicode/plans/deploy.md": "Run !`whoami`" })
    expect(await tmp.fingerprint()).not.toBe(changed)
  })

  test("checks only the entry points and imports of a configured plugin folder that is too large", async () => {
    await using tmp = await project({
      ".jollicode/jollicode.json": '{"plugins":["../"]}',
      "server.ts": 'import "./lib/used"',
      "lib/used.ts": plugin,
      "lib/other.ts": plugin,
    })
    const whole = await tmp.fingerprint()
    const asset = path.join(tmp.root, "dist", "asset.bin")
    await fs.mkdir(path.dirname(asset))
    await fs.writeFile(asset, "")
    await fs.truncate(asset, 21 * 1024 * 1024)
    const before = await tmp.fingerprint()
    expect(before).not.toBe(whole)
    expect((await tmp.read()).partial).toEqual([""])
    await write(tmp.root, { "lib/other.ts": plugin + " " })
    expect(await tmp.fingerprint()).toBe(before)
    await checkInputs(tmp, before, ["lib/used.ts", "package.json"])
  })

  test("reuses a trace until something changes at a path that it looked at", async () => {
    await using tmp = await project({
      "jollicode.json": '{"mcp":{"servers":{"local":{"type":"local","command":["bun","./app/run.ts"]}}}}',
      "app/run.ts": 'import "./dep"; import "pkg"; import "alias"',
      "app/dep.js": plugin,
      "node_modules/pkg/package.json": '{"name":"pkg","main":"main.js"}',
      "node_modules/pkg/main.js": plugin,
      "tsconfig.json": '{"extends":"./base.json"}',
      "base.json": "{}",
      "other/alias.ts": plugin,
    })
    const settle = () => Bun.sleep(150)
    const trace = () =>
      ProjectTrustModules.collect(
        tmp.root,
        tmp.root,
        [{ file: path.join(tmp.root, "app/run.ts") }],
        new Map(),
        new Map(),
        async () => "",
      )
    await settle()
    const first = await trace()
    expect(await trace()).toBe(first)
    // Same size, so only the file's times and content differ.
    await write(tmp.root, { "app/dep.js": plugin.replace("{}", "[]") })
    await settle()
    const edited = await trace()
    expect(edited).not.toBe(first)
    expect(await trace()).toBe(edited)
    for (const [file, text] of [
      ["app/dep.ts", plugin],
      ["app/node_modules/pkg/index.js", plugin],
      ["base.json", '{"compilerOptions":{"paths":{"alias":["./other/alias.ts"]}}}'],
    ]) {
      const before = await trace()
      await write(tmp.root, { [file]: text })
      await settle()
      expect(await trace(), file).not.toBe(before)
    }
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
    expect((await tmp.read(path.join(tmp.home, ".config", "jollicode"), filesystem)).files).toEqual([])
  })

  test("follows v2 discovery when the project layer is disabled", async () => {
    await using tmp = await project({
      "jollicode.json": "{}",
      ".jollicode/plugin/a.ts": 'require("../../jollicode.json")',
    })
    expect((await tmp.read(tmp.root, tmp.root, true)).files).toEqual([])
  })

  test("includes a provider package declared above the workspace in the fingerprint", async () => {
    await using tmp = await project({})
    const before = await tmp.fingerprint()
    await write(tmp.home, { "jollicode.json": JSON.stringify({providers: {local: {package: "example"}}}) })
    const after = await tmp.read()
    expect(after.fingerprint).toStartWith("v2:")
    expect(after.fingerprint).not.toBe(before)
    expect(ProjectTrustItems.list(after, {directory: tmp.root, worktree: tmp.root})).toContainEqual(
      expect.objectContaining({path: "../jollicode.json", kind: "setting"}),
    )
  })
})
