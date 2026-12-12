import whichPkg from "which"
import path from "path"
import { Global } from "../global"

/**
 * The program `cmd` names along `PATH`. `strict`, for the shell Jolli Code runs commands in: only an entry that names
 * a directory whatever the working directory is searched, and on Windows a program found only in the working
 * directory, where npm's `which` looks first as cmd does, is never taken unless `PATH` names it.
 */
export function which(cmd: string, env?: NodeJS.ProcessEnv, opts?: { readonly strict?: boolean }) {
  const base = env?.PATH ?? env?.Path ?? process.env.PATH ?? process.env.Path ?? ""
  const strict = opts?.strict === true
  const searched = strict ? absoluteEntries(base, process.platform).join(path.delimiter) : base
  const full = searched ? searched + path.delimiter + Global.Path.bin : Global.Path.bin
  const windows = strict && process.platform === "win32"
  const result = whichPkg.sync(cmd, {
    nothrow: true,
    // Every match only where the first may be one `onlyInCwd` turns down: elsewhere one stat per entry is enough.
    all: windows,
    path: full,
    pathExt: env?.PATHEXT ?? env?.PathExt ?? process.env.PATHEXT ?? process.env.PathExt,
  })
  const found = Array.isArray(result) ? result : typeof result === "string" ? [result] : []
  return found.find((file) => !windows || !onlyInCwd(cmd, file, full, process.platform, process.cwd())) ?? null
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
