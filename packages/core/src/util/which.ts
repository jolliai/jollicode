import whichPkg from "which"
import path from "path"
import { existsSync, lstatSync } from "fs"

/**
 * The program `cmd` names along `PATH`, then `bin`. `strict`, for the shell commands run in: only an entry that names
 * a directory whatever the working directory is searched, and on Windows a program found only in the working
 * directory, where npm's `which` looks first as cmd does, is never taken unless `PATH` names it.
 */
export function which(cmd: string, env?: NodeJS.ProcessEnv, bin?: string, opts?: { readonly strict?: boolean }) {
  const base = env?.PATH ?? env?.Path ?? process.env.PATH ?? process.env.Path ?? ""
  const strict = opts?.strict === true
  const searched = strict ? absoluteEntries(base, process.platform).join(path.delimiter) : base
  const full = searched && bin ? searched + path.delimiter + bin : searched || bin
  const pathExt = env?.PATHEXT ?? env?.PathExt ?? process.env.PATHEXT ?? process.env.PathExt
  // npm's `which` reads a missing search path as `PATH`, and an empty one as the working directory.
  if (strict && !full) return null
  if (!strict || process.platform !== "win32")
    return whichPkg.sync(cmd, { nothrow: true, path: full, pathExt }) ?? appExecutionAlias(cmd, full)
  // Every match, so one found only because npm's `which` looked in the working directory first is passed over.
  const found = whichPkg.sync(cmd, { nothrow: true, all: true, path: full, pathExt }) ?? []
  return (
    found.find((file) => !onlyInCwd(cmd, file, full ?? "", process.platform, process.cwd())) ??
    appExecutionAlias(cmd, full)
  )
}

/**
 * The entries of `value` that name a directory whatever the working directory: an empty or relative entry is read
 * from it, so a `./bash` written into the project would be found for `bash`. On Windows only a path on a drive, as
 * the shell tool's own `PATH` takes it: never `\bin`, read on the current drive, nor a share. Split at every `;`, as
 * npm's `which` splits what it is given: a quoted entry holding a `;` is dropped whole (its pieces are neither quoted
 * nor on a drive), where keeping it would hand `which` its pieces again, one of them relative.
 */
export function absoluteEntries(value: string, platform: NodeJS.Platform) {
  return value.split(platform === "win32" ? path.win32.delimiter : path.posix.delimiter).filter((entry) => {
    const dir = entry.replace(/^"(.*)"$/, "$1")
    return platform === "win32" ? /^[A-Za-z]:[\\/]/.test(dir) : path.posix.isAbsolute(dir)
  })
}

/**
 * Whether `file` was found only because npm's `which` looks in the working directory first on Windows, as cmd does:
 * a program anyone who can write there could have put there, such as an agent writing a `pwsh.exe` into the project
 * the server started in. A name with a directory in it, or a working directory `searched` names, is taken as it is.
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
