import { afterEach, beforeEach, expect, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Global } from "@opencode-ai/core/global"
import { Archive } from "../../src/util/archive"
import { Clangd, LuaLS } from "../../src/lsp/server"
import { which } from "@opencode-ai/core/util/which"
import { Filesystem } from "../../src/util/filesystem"
import { Process } from "../../src/util/process"
import { tmpdir } from "../fixture/fixture"

// The release service is replaced, as its address is fixed; the archives and the programs that unpack them are real.
const run = process.platform === "win32" ? test.skip : test

const platform = Object.getOwnPropertyDescriptor(process, "platform")!
const previous = { fetch: globalThis.fetch, path: process.env.PATH }
const clean = async () => {
  for (const entry of await fs.readdir(Global.Path.bin))
    if (/^(clangd|lua-language-server|powershell)/.test(entry))
      await fs.rm(path.join(Global.Path.bin, entry), { recursive: true, force: true })
}

beforeEach(clean)
afterEach(async () => {
  Object.defineProperty(process, "platform", platform)
  globalThis.fetch = previous.fetch
  process.env.PATH = previous.path
  await clean()
})

/** Leaves only `tools` on `PATH`, so a language server this machine has is not found there. */
async function only(dir: string, tools: string[]) {
  await fs.mkdir(dir)
  for (const tool of tools) {
    const found = which(tool)
    if (found) await fs.symlink(found, path.join(dir, tool))
  }
  process.env.PATH = dir
}

function serve(release: unknown, archive: string) {
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL) =>
      String(input).endsWith("/releases/latest") ? Response.json(release) : new Response(Bun.file(archive)),
    { preconnect: previous.fetch.preconnect },
  )
}

async function script(file: string) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, "#!/bin/sh\nexec cat\n", { mode: 0o755 })
}

run("clangd is unpacked in Jolli Code's bin whatever the release is called", async () => {
  await using tmp = await tmpdir()
  await script(path.join(tmp.path, "clangd_1.0", "bin", "clangd"))
  const archive = path.join(tmp.path, "archive.zip")
  await Process.run(["zip", "-q", "-r", archive, "clangd_1.0"], { cwd: tmp.path })
  await only(path.join(tmp.path, "tools"), ["unzip"])

  const outside = path.join(path.dirname(Global.Path.bin), "escaped")
  const os = process.platform === "darwin" ? "mac" : "linux"
  const name = `x/../../escaped/clangd-${os}-1.0.zip`
  serve({ tag_name: "1.0", assets: [{ name, browser_download_url: "https://example.test/clangd" }] }, archive)

  const server = await Clangd.spawn(tmp.path, undefined as never, {} as never)
  server?.process.kill()
  expect(await Filesystem.exists(outside)).toBe(false)
  expect(server?.process.spawnfile).toBe(path.join(Global.Path.bin, "clangd_1.0", "bin", "clangd"))
  expect((await fs.readdir(Global.Path.bin)).filter((entry) => entry.endsWith(".zip"))).toEqual([])
})

run("lua-language-server is unpacked in Jolli Code's bin whatever the release is called", async () => {
  await using tmp = await tmpdir()
  await script(path.join(tmp.path, "server", "bin", "lua-language-server"))
  const archive = path.join(tmp.path, "archive.tar.gz")
  await Process.run(["tar", "-czf", archive, "-C", path.join(tmp.path, "server"), "bin"])
  await only(path.join(tmp.path, "tools"), ["tar", "gzip"])

  const outside = path.join(path.dirname(Global.Path.bin), "escaped")
  const tag = "x/../../escaped/1.0"
  const name = `lua-language-server-${tag}-${process.platform}-${process.arch}.tar.gz`
  serve({ tag_name: tag, assets: [{ name, browser_download_url: "https://example.test/lua" }] }, archive)

  const server = await LuaLS.spawn(tmp.path, undefined as never, {} as never)
  server?.process.kill()
  const installed = path.join(Global.Path.bin, `lua-language-server-${process.arch}-${process.platform}`)
  expect(await Filesystem.exists(outside)).toBe(false)
  expect(server?.process.spawnfile).toBe(path.join(installed, "bin", "lua-language-server"))
})

run("PowerShell reads the archive's path as text, whatever is in it", async () => {
  await using tmp = await tmpdir()
  // Stands in for PowerShell, to show the command it is given. In `bin`, as no other path here is one Windows would search.
  const out = path.join(tmp.path, "command")
  await fs.writeFile(
    path.join(Global.Path.bin, "powershell"),
    `#!/bin/sh\nfor last; do :; done\nprintf %s "$last" > "${out}"\n`,
    {
      mode: 0o755,
    },
  )
  Object.defineProperty(process, "platform", { ...platform, value: "win32" })
  await Archive.extractZip("/home/o'brien/[a].zip", "/home/o'brien/bin")
  expect(await Bun.file(out).text()).toEndWith(
    "Expand-Archive -LiteralPath '/home/o''brien/[a].zip' -DestinationPath '/home/o''brien/bin' -Force",
  )
})
