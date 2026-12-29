import whichPkg from "which"
import path from "path"
import { existsSync, lstatSync } from "fs"

import { Global } from "./global.js"

/**
 * The program `cmd` names along `PATH`, then in the supplied bin directory, if any; `null` when there is none.
 *
 * Never one the working directory supplies: that is usually the student's project, where an agent can write, and what
 * Jolli Code starts itself runs outside the egress guard. So only an entry that names a directory whatever the working
 * directory is searched, and on Windows a program found only in the working directory, where npm's `which` looks first
 * as cmd does, is not taken unless `PATH` names it. A program meant to come from the project is named by its path there
 * (`node_modules/.bin/biome`), never looked up here.
 */
export function which(cmd: string, env?: NodeJS.ProcessEnv, bin?: string) {
  const base = env?.PATH ?? env?.Path ?? process.env.PATH ?? process.env.Path ?? ""
  const entries = absoluteEntries(base, process.platform)
  if (bin && path.isAbsolute(bin)) entries.push(bin)
  // An empty search path makes npm's which look in the working directory.
  if (!entries.length) return null
  const full = entries.join(path.delimiter)
  const options = {
    nothrow: true,
    path: full,
    pathExt: env?.PATHEXT ?? env?.PathExt ?? process.env.PATHEXT ?? process.env.PathExt,
  } as const
  const supplied = (file: string) =>
    process.platform === "win32" && onlyInCwd(cmd, file, full, process.platform, process.cwd())
  const first = whichPkg.sync(cmd, options)
  if (!first) return appExecutionAlias(cmd, full)
  if (!supplied(first)) return first
  // Every match only when the first is turned down: this runs before each git command, and is slow on Windows.
  return whichPkg.sync(cmd, { ...options, all: true })?.find((file) => !supplied(file)) ?? appExecutionAlias(cmd, full)
}

/**
 * What to start for `cmd`. Core, the CLI and the TUI start a program by name through this, because starting a bare name
 * looks in the child's working directory on Windows, and reads a relative `PATH` entry from it everywhere.
 *
 * A name with a directory in it is taken as it is. One that is not found is named in the last directory searched,
 * where it is not, so that starting it fails as a missing program does instead of being looked for again.
 *
 * Desktop also loads this module through built-in plugins such as SSH. Desktop and WSL use `system32` for Windows
 * system programs. Browser and clipboard helpers in third-party packages handle their own program lookup.
 */
export function program(cmd: string, env?: NodeJS.ProcessEnv) {
  if (/[\\/]/.test(cmd)) return cmd
  return which(cmd, env, Global.Path.bin) ?? path.join(Global.Path.bin, cmd)
}

/**
 * The environment to start `file` with. On Windows a program that is no `.exe` or `.com` is a script cmd runs, and cmd
 * looks in the working directory before `PATH` for each program the script names. npm's shims name one: they run a bare
 * `node` when no `node.exe` is beside them, so a `node.bat` an agent wrote into the project would run. This variable
 * makes cmd use `PATH` alone. The script's own children inherit it.
 *
 * A shell is an `.exe`, so the student's terminal and commands are left as they are: `build.bat` still runs from the
 * project there. Two things are not covered: a relative `PATH` entry the student set up, which the script still reads
 * from the working directory, and the student's `EDITOR`, whose own terminals would inherit the variable.
 */
export function programEnv<Env extends NodeJS.ProcessEnv | undefined>(
  file: string,
  env: Env,
  platform: NodeJS.Platform = process.platform,
) {
  if (platform !== "win32" || /\.(?:com|exe)$/i.test(file)) return env
  return { ...(env ?? process.env), NoDefaultCurrentDirectoryInExePath: "1" }
}

/**
 * The entries of `value` that name a directory whatever the working directory: an empty or relative entry is read
 * from it, so a `./bash` written into the project would be found for `bash`. On Windows a path on a drive or a share
 * (`\\server\tools`), never `\bin`, read on the current drive, nor a device path (`\\?\`, `\\.\`). Split at every `;`,
 * as npm's `which` splits what it is given: a quoted entry holding a `;` is dropped whole (its pieces are neither quoted
 * nor absolute), where keeping it would hand `which` its pieces again, one of them relative.
 */
export function absoluteEntries(value: string, platform: NodeJS.Platform) {
  return value.split(platform === "win32" ? path.win32.delimiter : path.posix.delimiter).filter((entry) => {
    const dir = entry.replace(/^"(.*)"$/, "$1")
    return platform === "win32"
      ? /^([A-Za-z]:[\\/]|[\\/]{2}[^\\/?.][^\\/]*[\\/][^\\/])/.test(dir)
      : path.posix.isAbsolute(dir)
  })
}

/**
 * Whether `file` was found only because npm's `which` looks in the working directory first on Windows, as cmd does:
 * a program anyone who can write there could have put there, such as an agent writing a `pwsh.exe` into the project
 * Jolli Code started in. A name with a directory in it, or a working directory `searched` names, is taken as it is.
 */
export function onlyInCwd(cmd: string, file: string, searched: string, platform: NodeJS.Platform, cwd: string) {
  if (platform !== "win32" || /[\\/]/.test(cmd)) return false
  const fold = (dir: string) => path.win32.resolve(cwd, dir).toLowerCase()
  return (
    fold(path.win32.dirname(file)) === fold(cwd) &&
    !searched
      .split(path.win32.delimiter)
      .some((entry) => entry !== "" && fold(entry.replace(/^"(.*)"$/, "$1")) === fold(cwd))
  )
}

// Microsoft Store apps, such as PowerShell 7, put app execution aliases in WindowsApps on PATH. They launch like
// any executable, but stat rejects them with EACCES, so `which` skips them.
export function isAppExecutionAlias(file: string) {
  return (
    process.platform === "win32" &&
    lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() === true &&
    existsSync(file)
  )
}

function appExecutionAlias(cmd: string, search: string | undefined) {
  if (process.platform !== "win32" || !search || path.win32.dirname(cmd) !== ".") return null
  const name = path.win32.extname(cmd).toLowerCase() === ".exe" ? cmd : cmd + ".exe"
  return (
    search
      .split(path.win32.delimiter)
      .filter(Boolean)
      .map((dir) => path.win32.join(dir.replace(/^"(.*)"$/, "$1"), name))
      .find(isAppExecutionAlias) ?? null
  )
}
