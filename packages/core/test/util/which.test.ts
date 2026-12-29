import { describe, expect, test } from "bun:test"
import { existsSync, rmdirSync } from "fs"
import fs from "fs/promises"
import path from "path"
import { absoluteEntries, onlyInCwd, program, programEnv, which } from "@opencode/core/util/which"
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
  test("keeps only entries that name a directory whatever the working directory", () => {
    expect(absoluteEntries(":/usr/bin:.:bin::/opt/bin:", "linux")).toEqual(["/usr/bin", "/opt/bin"])
    expect(absoluteEntries('C:\\Windows;;.;tools;\\bin;\\\\srv\\share;"C:\\Program Files\\Git\\cmd"', "win32")).toEqual(
      ["C:\\Windows", "\\\\srv\\share", '"C:\\Program Files\\Git\\cmd"'],
    )
  })

  test("keeps a Windows share, where Git Bash may be installed, and never a device path or a bare server", () => {
    expect(
      absoluteEntries("\\\\server\\tools\\Git\\bin;//server/tools;\\\\?\\C:\\proj;\\\\.\\C:\\proj;\\\\server", "win32"),
    ).toEqual(["\\\\server\\tools\\Git\\bin", "//server/tools"])
  })

  test("drops a quoted Windows entry holding a semicolon whole, as npm's which would split it", () => {
    expect(absoluteEntries('"C:\\a;b";C:\\Windows', "win32")).toEqual(["C:\\Windows"])
  })
})

describe("a program is never one the working directory supplies", () => {
  /** Runs `body` with `dir` as the working directory, where an agent could have written a program. */
  async function inside(dir: string, body: () => void) {
    const previous = process.cwd()
    process.chdir(dir)
    try {
      body()
    } finally {
      process.chdir(previous)
    }
  }

  // POSIX permits removing the current directory while a process is in it.
  test.skipIf(process.platform === "win32")(
    "searches absolute entries after the working directory is removed",
    async () => {
      await using tmp = await tmpdir()
      const cwd = path.join(tmp.path, "removed")
      await fs.mkdir(cwd)
      const file = await cmd(tmp.path, "lookup")
      await inside(cwd, () => {
        rmdirSync(cwd)
        expect(which("lookup", env(tmp.path))).toBe(file)
      })
    },
  )

  test("skips an empty or relative PATH entry", async () => {
    await using tmp = await tmpdir()
    const bin = path.join(tmp.path, "bin")
    await fs.mkdir(bin)
    const file = await cmd(bin, "strict-probe")
    await cmd(tmp.path, "strict-probe")
    await inside(tmp.path, () => {
      expect(which("strict-probe", env("bin"))).toBeNull()
      expect(which("strict-probe", env(["", ".", "bin"].join(path.delimiter)))).toBeNull()
      same(which("strict-probe", env(["", ".", bin].join(path.delimiter))), file)
    })
  })

  // Windows, where npm's `which` looks in the working directory before `PATH`, is what this one is for.
  test("skips the working directory itself, and still finds the one on PATH after it", async () => {
    await using tmp = await tmpdir()
    const bin = path.join(tmp.path, "bin")
    await fs.mkdir(bin)
    await cmd(tmp.path, "strict-probe")
    await inside(tmp.path, () => expect(which("strict-probe", env(bin))).toBeNull())
    const file = await cmd(bin, "strict-probe")
    await inside(tmp.path, () => same(which("strict-probe", env(bin)), file))
  })

  test("program gives an absolute path to start, whether or not the program is there", async () => {
    await using tmp = await tmpdir()
    const bin = path.join(tmp.path, "bin")
    await fs.mkdir(bin)
    await cmd(tmp.path, "strict-probe")
    await inside(tmp.path, () => {
      const missing = program("strict-probe", env(["", bin].join(path.delimiter)))
      expect(path.isAbsolute(missing)).toBe(true)
      expect(existsSync(missing)).toBe(false)
    })
    const file = await cmd(bin, "strict-probe")
    same(program("strict-probe", env(bin)), file)
  })

  test("program leaves a name with a directory in it as it is", () => {
    expect(program("./vendor/bin/pint", env(""))).toBe("./vendor/bin/pint")
    expect(program("/opt/tool", env(""))).toBe("/opt/tool")
  })
})

describe("the server bin", () => {
  test("still searches the server's own bin directory", async () => {
    await using tmp = await tmpdir()
    const file = await cmd(tmp.path, "strict-bin-probe")
    same(which("strict-bin-probe", env("relative"), tmp.path), file)
  })
})

describe("programEnv", () => {
  const PATH = { PATH: "C:\\Windows" }

  test("keeps cmd from looking in the working directory for what a script names", () => {
    for (const file of ["C:\\npm\\prettier.cmd", "C:\\npm\\tool.BAT", "C:\\cache\\.bin\\prettier"])
      expect(programEnv(file, PATH, "win32")).toEqual({ ...PATH, NoDefaultCurrentDirectoryInExePath: "1" })
  })

  test("still passes on Jolli Code's own environment when none is given", () => {
    expect(programEnv("C:\\npm\\prettier.cmd", undefined, "win32")).toEqual({
      ...process.env,
      NoDefaultCurrentDirectoryInExePath: "1",
    })
  })

  test("leaves a shell, any other executable, and other platforms as they are", () => {
    expect(programEnv("C:\\Windows\\System32\\cmd.exe", PATH, "win32")).toBe(PATH)
    expect(programEnv("C:\\Windows\\System32\\more.COM", PATH, "win32")).toBe(PATH)
    expect(programEnv("/usr/bin/prettier", PATH, "linux")).toBe(PATH)
    expect(programEnv("/usr/bin/prettier", undefined, "darwin")).toBeUndefined()
  })
})
