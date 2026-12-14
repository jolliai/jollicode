import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { absoluteEntries, onlyInCwd, which } from "@opencode/core/util/which"
import { appExecutionAlias } from "../fixture/app-execution-alias"
import { tmpdir } from "../fixture/tmpdir"

const alias = appExecutionAlias()

async function cmd(dir: string, name: string, exec = true) {
  const ext = process.platform === "win32" ? ".cmd" : ""
  const file = path.join(dir, name + ext)
  const body = process.platform === "win32" ? "@echo off\r\n" : "#!/bin/sh\n"
  await fs.writeFile(file, body)
  if (process.platform !== "win32") {
    await fs.chmod(file, exec ? 0o755 : 0o644)
  }
  return file
}

function env(PATH: string): NodeJS.ProcessEnv {
  return {
    PATH,
    PATHEXT: process.env["PATHEXT"],
  }
}

function envPath(Path: string): NodeJS.ProcessEnv {
  return {
    Path,
    PathExt: process.env["PathExt"] ?? process.env["PATHEXT"],
  }
}

function same(a: string | null, b: string) {
  if (process.platform === "win32") {
    expect(a?.toLowerCase()).toBe(b.toLowerCase())
    return
  }

  expect(a).toBe(b)
}

describe("util.which", () => {
  test("returns null when command is missing", () => {
    expect(which("opencode-missing-command-for-test")).toBeNull()
  })

  test("uses first PATH match", async () => {
    await using tmp = await tmpdir()
    const a = path.join(tmp.path, "a")
    const b = path.join(tmp.path, "b")
    await fs.mkdir(a)
    await fs.mkdir(b)
    const first = await cmd(a, "dupe")
    await cmd(b, "dupe")

    same(which("dupe", env([a, b].join(path.delimiter))), first)
  })

  test("returns null for non-executable file on unix", async () => {
    if (process.platform === "win32") return

    await using tmp = await tmpdir()
    const bin = path.join(tmp.path, "bin")
    await fs.mkdir(bin)
    await cmd(bin, "noexec", false)

    expect(which("noexec", env(bin))).toBeNull()
  })

  test("uses PATHEXT on windows", async () => {
    if (process.platform !== "win32") return

    await using tmp = await tmpdir()
    const bin = path.join(tmp.path, "bin")
    await fs.mkdir(bin)
    const file = path.join(bin, "pathext.CMD")
    await fs.writeFile(file, "@echo off\r\n")

    expect(which("pathext", { PATH: bin, PATHEXT: ".CMD" })).toBe(file)
  })

  // Skipped where no Microsoft Store app is installed for the user; see the fixture.
  test.skipIf(!alias)("finds a Microsoft Store app execution alias on windows", () => {
    same(which(path.parse(alias!.name).name, env(alias!.dir)), alias!.file)
  })

  test("uses Windows Path casing fallback", async () => {
    if (process.platform !== "win32") return

    await using tmp = await tmpdir()
    const bin = path.join(tmp.path, "bin")
    await fs.mkdir(bin)
    const file = await cmd(bin, "mixed")

    same(which("mixed", envPath(bin)), file)
  })
})

describe("onlyInCwd", () => {
  test("refuses on Windows a program found only in the working directory", () => {
    expect(onlyInCwd("pwsh", "C:\\proj\\pwsh.exe", "C:\\Windows;C:\\Tools", "win32", "C:\\Proj")).toBe(true)
  })

  test("keeps it when PATH names the working directory, or the name has a directory in it", () => {
    expect(onlyInCwd("pwsh", "C:\\proj\\pwsh.exe", 'C:\\Windows;"C:\\proj\\"', "win32", "C:\\proj")).toBe(false)
    expect(onlyInCwd(".\\pwsh", "C:\\proj\\pwsh.exe", "C:\\Windows", "win32", "C:\\proj")).toBe(false)
  })

  test("keeps a program found elsewhere, and never applies off Windows", () => {
    expect(onlyInCwd("pwsh", "C:\\Tools\\pwsh.exe", "C:\\Tools", "win32", "C:\\proj")).toBe(false)
    expect(onlyInCwd("ls", "/proj/ls", "/usr/bin", "linux", "/proj")).toBe(false)
  })
})

describe("absoluteEntries", () => {
  test("keeps only entries that name a directory whatever the working directory, on Windows a drive path", () => {
    expect(absoluteEntries(":/usr/bin:.:bin::/opt/bin:", "linux")).toEqual(["/usr/bin", "/opt/bin"])
    expect(absoluteEntries('C:\\Windows;;.;tools;\\bin;\\\\srv\\share;"C:\\Program Files\\Git\\cmd"', "win32")).toEqual(
      ["C:\\Windows", '"C:\\Program Files\\Git\\cmd"'],
    )
  })

  test("drops a quoted Windows entry holding a semicolon whole, as npm's which would split it", () => {
    expect(absoluteEntries('"C:\\a;b";C:\\Windows', "win32")).toEqual(["C:\\Windows"])
  })
})

describe("which strict", () => {
  test("skips an empty or relative PATH entry only when strict", async () => {
    await using tmp = await tmpdir()
    const bin = path.join(tmp.path, "bin")
    await fs.mkdir(bin)
    const file = await cmd(bin, "strict-probe")
    // The same directory named from the working directory, which a relative path cannot do across drives on Windows.
    const previous = process.cwd()
    process.chdir(tmp.path)
    const found = [
      which("strict-probe", env("bin"), undefined, { strict: true }),
      which("strict-probe", env(bin), undefined, { strict: true }),
      which("strict-probe", env("bin")),
      which("strict-probe", env(""), undefined, { strict: true }),
    ]
    process.chdir(previous)
    expect(found[0]).toBeNull()
    same(found[1], file)
    expect(found[2]).not.toBeNull()
    expect(found[3]).toBeNull()
  })

  test("still searches the server's own bin directory when strict", async () => {
    await using tmp = await tmpdir()
    const file = await cmd(tmp.path, "strict-bin-probe")
    same(which("strict-bin-probe", env("relative"), tmp.path, { strict: true }), file)
  })
})
