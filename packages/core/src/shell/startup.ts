export * as ShellStartup from "./startup.js"

/**
 * WHAT THE BASH TOOL'S SHELL MAY RUN BEFORE THE COMMAND IT IS GIVEN: nothing the agent could have planted where the
 * shell reads it on its own.
 *
 * The egress guard reads a command's text and lets one it reads as sending nothing run, such as `ls -l`. A shell can
 * run other code first, and that code can replace the command:
 *
 * - The tool starts only a shell it knows how to start without its startup files (`ShellSelect.startable`); any
 *   other, such as tcsh or csh, which read `~/.tcshrc` or `~/.cshrc` for every `-c`, is replaced by bash, or by
 *   PowerShell, Git Bash or cmd on Windows.
 * - zsh reads `~/.zshenv` (or `$ZDOTDIR/.zshenv`) on every start, `zsh -c` included, so an alias or function there
 *   replaces any command. The tool starts zsh with `-f` (`ShellSelect.args`), which reads no startup file but the
 *   root-owned `/etc/zshenv`. PowerShell starts with `-NoProfile` on every platform.
 * - bash runs the file `BASH_ENV` names when it runs `bash -c`, defines a function for each `BASH_FUNC_<name>%%`
 *   variable it inherits, and takes its options from `SHELLOPTS` and `BASHOPTS`: with `xtrace` on, it expands `PS4`,
 *   command substitutions included, before every command. All of them, and `BASH_XTRACEFD`, are removed unless the
 *   student's own environment holds the same value (as an HPC login's Lmod sets `BASH_ENV` and `BASH_FUNC_module%%`),
 *   as is every other variable below that runs code first: a plugin can add or change none of them. Built with
 *   `SSH_SOURCE_BASHRC` (Debian's, Ubuntu's and macOS's are), bash also reads `~/.bashrc` when `SSH_CLIENT` is set and
 *   it takes itself for the top-level shell, as it does with no `SHLVL`, one it cannot parse, or one of 999 or more,
 *   which it resets to 1; so `SHLVL` is always 1. `ENV` is kept: no shell reads it when not interactive, and a project
 *   may use it as its own setting. So are variables that load code into a program (`LD_PRELOAD`, `GIT_CONFIG_*`): the
 *   agent cannot set the student's environment, and a plugin, which can, is not bounded by the guard anyway.
 * - A POSIX shell looks a program up along `PATH`, and an empty or relative entry is read from the working directory,
 *   so a `./ls` the agent wrote runs in place of `ls`; so is an empty `PATH`, and an unset one falls back to a default
 *   ending in `.`. Every such entry is removed, and so is an absolute one inside a directory the agent writes without
 *   asking (the project, its worktree, the working directory, tool output, the temporary and plan directories), unless
 *   the student's own `PATH` already held it: a virtual environment or a project `bin` the student set up stays. A
 *   `PATH` left with nothing gets the system's own directories. An entry starting `~`, which bash looks up from `HOME`,
 *   is read with the student's own home directory.
 * - The guard reads as sending nothing only a closed set of programs: shell builtins, `ls`, `cat`, `grep`, `find`,
 *   `curl -q`, `wget --no-config`, and the version queries of `git` and of the shells its table names, GNU `parallel`
 *   (a Perl script) and PowerShell among them. Every search list those programs or their loaders read is read as
 *   `PATH` is (`LISTS`), and left out when nothing is left of it. A program the guard comes to read must have its own
 *   lists added here. Lists no such program reads, such as `PYTHONPATH` or `NODE_PATH`, are kept as the student set
 *   them. Perl's `PERL5OPT` and `PERL_USE_UNSAFE_INC`, which can make `parallel --version` load a module from the
 *   project, are removed, as are the .NET host's startup hooks and the runtime's profiler; and when a plugin moved
 *   `HOME` or an XDG home, PowerShell's configuration and module homes (`XDG_CONFIG_HOME`, `XDG_DATA_HOME`) are put
 *   back where the student's own environment has them, whatever the shell, as `pwsh --version` runs under any of them.
 * - An entry whose meaning depends on who reads it, or that has many names (on Linux anything a name or a link of it
 *   leads under `/proc` or `/dev`; on Windows a share, a `\\?\` path or a short name), is never taken unless the
 *   student's own list held it: the server cannot tell from its own process what the shell would find there.
 *
 * "The student's own environment" is the session's environment when its client sent one (the TUI sends its terminal's),
 * otherwise the one this server started with ({@link startupEnv}).
 *
 * Programs in the directories the student's own `PATH` names are still found there, and the agent may be able to write
 * into some of them (an activated virtual environment, Homebrew's or nvm's); that is a known gap of the guard. This is
 * no process sandbox: it only makes the command that runs the one the guard read. Same-user isolation
 * (`specs/v2/jolli-same-user-isolation.md`) owns removing the application's own secrets (`BrandEnv.isSensitive`) from
 * every command's environment, this one included.
 *
 * The student's own `!` commands, the server's shell API and automations are not judged by the guard and read their
 * startup files on purpose; they never come here.
 */

import { Effect, type FileSystem } from "effect"
import { realpath } from "fs/promises"
import os from "os"
import path from "path"

export type Variables = Readonly<Record<string, string | undefined>>

type Files = Pick<FileSystem.FileSystem, "readLink" | "realPath">

/**
 * Variables from which a shell takes code to run, or options that make it run some, before the command; Perl's
 * options and its unsafe `@INC`, from which `parallel --version` would load a module out of the project (`-Ilib -Mx`,
 * or `.`) before it reads `--version`; and the .NET host's startup hooks and extra dependencies, from which PowerShell
 * (the shell, or `pwsh --version`) would load an assembly out of the project as it starts; see also {@link RUNTIME}.
 */
const RUNS_FIRST = new Set([
  "BASH_ENV",
  "SHELLOPTS",
  "BASHOPTS",
  "PS4",
  "BASH_XTRACEFD",
  "PERL5OPT",
  "PERL_USE_UNSAFE_INC",
  "DOTNET_STARTUP_HOOKS",
  "DOTNET_ADDITIONAL_DEPS",
])

/**
 * The .NET runtimes' profiler settings (`CORECLR_PROFILER_PATH_64` for .NET, `COR_PROFILER_PATH` for the .NET
 * Framework that Windows PowerShell runs on), which load a library as it starts, and `DOTNET_ROOT`, from which a
 * PowerShell installed as a .NET tool loads its runtime.
 */
const RUNTIME = /^(CORECLR_|COR_|DOTNET_ROOT)/

/** The variables bash turns into functions of the same name. */
const EXPORTED_FUNCTION = /^BASH_FUNC_/

/**
 * The search lists of directories that the programs the guard reads as sending nothing, or their loaders, read one
 * entry at a time, with how each is split when not by the platform's delimiter: `PATH` for programs; PowerShell's
 * modules; glibc's libraries (split at `;` too), conversion modules and locales; every list of macOS's `dyld`; and
 * Perl's modules, which `parallel --version` loads first.
 */
const LISTS: ReadonlyArray<{ readonly name: RegExp; readonly split?: RegExp }> = [
  { name: /^PATH$/i },
  { name: /^PSModulePath$/i },
  { name: /^LD_LIBRARY_PATH$/, split: /[:;]/ },
  { name: /^(GCONV_PATH|LOCPATH)$/ },
  { name: /^DYLD_\w*PATH$/ },
  { name: /^(PERL5LIB|PERLLIB)$/i },
]

/** As many links as the kernel follows before it gives up (`ELOOP`). */
const MAX_LINKS = 40

/**
 * The environment this server started with, taken once, before any plugin or tool could change it: the baseline for
 * a command whose session sent no environment of its own.
 */
export const startupEnv: Variables = { ...process.env }

/** The student's home directory as the system has it, for when the baseline holds no `HOME`. */
const startupHome = os.homedir()

type Options = {
  readonly platform: NodeJS.Platform
  /** The student's own environment, which names what the student set up. */
  readonly startup: Variables
}

/**
 * {@link env} for the bash tool: an entry is one the agent writes in when it is inside `roots` (each directory the
 * agent writes without asking), each read through its links first.
 */
export const isolate = Effect.fnUntraced(function* (
  fs: Files,
  input: Variables,
  opts: Options & { readonly roots: ReadonlyArray<string> },
) {
  const dirs = checked(input, opts)
  // Each root as the operating system spells it, and as it was given: a drive `subst` made (`P:` for `C:\proj`) is
  // spelled out by the one and kept by the other, as a plugin may name it either way. None is read when every entry
  // is the student's own.
  const roots = yield* Effect.forEach(dirs.length === 0 ? [] : opts.roots, (root) =>
    Effect.promise(() => realpath(root).catch(() => root)).pipe(
      Effect.flatMap((spelled) =>
        Effect.forEach([...new Set([spelled, root])], (each) => real(fs, each, opts.platform)),
      ),
      Effect.map((spellings) => spellings.filter((each) => each !== undefined)),
    ),
  )
  const reals = new Map(
    yield* Effect.forEach(dirs, (dir) =>
      real(fs, dir, opts.platform).pipe(Effect.map((resolved) => [dir, resolved] as const)),
    ),
  )
  // A directory whose links lead somewhere uncertain is taken for one the agent writes in. A root uncertain in every
  // spelling is passed over on Linux, as every entry that reaches it is uncertain too (`TMPDIR=/dev/shm`). On Windows
  // (a short name the native `realpath` could not spell out) nothing can be told inside it or not, so every entry is.
  const known = roots.flat()
  const blind = opts.platform === "win32" && roots.some((spellings) => spellings.length === 0)
  return env(input, {
    ...opts,
    writable: (dir) => {
      const resolved = reals.has(dir) ? reals.get(dir) : dir
      return blind || resolved === undefined || within(resolved, known, opts.platform)
    },
  })
})

/**
 * `input` without the variables that make a shell run code first, with `SHLVL` at 1, and with only those entries of
 * each search list a program the agent wrote cannot be found in: absolute, and either in the same list of the
 * student's own environment or not a directory `writable` says the agent writes freely. `PATH` gets the system's own
 * directories when none is left; any other list is left out.
 */
export function env(
  input: Variables,
  opts: Options & { readonly writable: (dir: string) => boolean },
): Record<string, string | undefined> {
  // Windows reads a variable's name in any case: every spelling is one variable, and the last one set (a plugin's,
  // after the server's own) is the one it holds.
  const nameOf = (key: string) => (opts.platform === "win32" ? key.toUpperCase() : key)
  const lists = listsOf(input, opts.platform)
  const kept = Object.entries(input).filter((entry) => {
    const name = nameOf(entry[0])
    // One the student's own environment holds is theirs, and no plugin's: kept as it is.
    if (RUNS_FIRST.has(name) || RUNTIME.test(name) || EXPORTED_FUNCTION.test(name))
      return entry[1] !== undefined && valueOf(opts.startup, entry[0], opts.platform) === entry[1]
    return name !== "SHLVL" && !lists.includes(name)
  })
  const keyOf = (name: string) => Object.keys(input).findLast((key) => nameOf(key) === nameOf(name)) ?? name
  const delimiter = opts.platform === "win32" ? path.win32.delimiter : path.posix.delimiter
  const filtered = lists.flatMap((name) => {
    const dirs = searched(name, valueOf(input, name, opts.platform) ?? "", opts)
    if (dirs.length > 0) return [[keyOf(name), dirs.join(delimiter)] as const]
    // An empty `PATH` is the working directory to a shell, and none at all its default, which ends in `.`.
    if (name !== "PATH") return []
    return [[keyOf(name), systemPath(opts).join(delimiter)] as const]
  })
  return {
    ...Object.fromEntries(kept),
    ...Object.fromEntries(filtered),
    ...powershellHomes(input, opts),
    [keyOf("SHLVL")]: "1",
  }
}

/**
 * The absolute entries of `input`'s search lists whether the agent writes in decides: those not in the same list of
 * the student's own environment. {@link isolate} reads each through its links before {@link env} asks about it.
 */
export function checked(input: Variables, opts: Options) {
  return listsOf(input, opts.platform).flatMap((name) => {
    const kept = startupEntries(name, opts)
    return entries(name, valueOf(input, name, opts.platform) ?? "", opts.platform)
      .filter((entry) => !kept.has(entry))
      .flatMap((entry) => {
        const dir = dirOf(entry, opts)
        return dir === undefined ? [] : [dir]
      })
  })
}

/**
 * `file` read through symbolic links as the kernel reads it, a link before any `..` after it (on Windows, which folds
 * `..` away first, after), one name at a time: each link by its own target, so a link whose target does not exist yet
 * is followed all the same, and `realpath` (which folds `..` away first, and reads `/proc/self/cwd` as the server's
 * own) only for a name that is no link. A name that does not exist, or cannot be read, is kept as it is. Undefined
 * once any name on the way is {@link uncertain}, or after more links than the kernel follows.
 */
export function real(fs: Files, file: string, platform: NodeJS.Platform) {
  const paths = platform === "win32" ? path.win32 : path.posix
  // Windows folds `..` away by the words before it reads a single name, so a junction before one is never followed.
  const spelled = platform === "win32" ? path.win32.normalize(file) : file
  const root = paths.parse(spelled).root
  return walk(fs, root, namesOf(spelled, root, platform), platform, 0)
}

/**
 * Whether `dir` is one of `roots` or inside one, all of them already read through their links, in any case on macOS
 * and Windows, whose file systems usually ignore it.
 */
export function within(dir: string, roots: ReadonlyArray<string>, platform: NodeJS.Platform) {
  const paths = platform === "win32" ? path.win32 : path.posix
  const fold = (file: string) => (platform === "darwin" || platform === "win32" ? file.toLowerCase() : file)
  return roots.some((root) => {
    const relative = paths.relative(fold(root), fold(dir))
    return (
      relative === "" || (!paths.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${paths.sep}`))
    )
  })
}

function walk(
  fs: Files,
  dir: string,
  names: ReadonlyArray<string>,
  platform: NodeJS.Platform,
  links: number,
): Effect.Effect<string | undefined> {
  const paths = platform === "win32" ? path.win32 : path.posix
  const name = names[0]
  const rest = names.slice(1)
  if (name === undefined) return Effect.succeed(dir)
  if (name === "..") return walk(fs, paths.dirname(dir), rest, platform, links)
  const next = paths.join(dir, name)
  if (uncertain(next, platform)) return Effect.succeed(undefined)
  return fs.readLink(next).pipe(
    Effect.matchEffect({
      // A link is followed by its own words, never by `realpath`, which reads `/proc/self/cwd` as the server's own.
      onSuccess: (target) => {
        if (links >= MAX_LINKS) return Effect.succeed(undefined)
        const root = paths.parse(target).root
        return walk(
          fs,
          paths.isAbsolute(target) ? root : dir,
          [...namesOf(target, root, platform), ...rest],
          platform,
          links + 1,
        )
      },
      // Not a link, or not there: `realpath` only spells its own name as the file system does (its case, a long name).
      onFailure: () =>
        fs.realPath(next).pipe(
          Effect.orElseSucceed(() => next),
          Effect.flatMap((resolved) =>
            uncertain(resolved, platform) ? Effect.succeed(undefined) : walk(fs, resolved, rest, platform, links),
          ),
        ),
    }),
  )
}

function namesOf(file: string, root: string, platform: NodeJS.Platform) {
  return file
    .slice(root.length)
    .split(platform === "win32" ? /[\\/]+/ : /\/+/)
    .filter((name) => name !== "" && name !== ".")
}

/** The system's own directories, never the working directory; on Windows those of the student's `SystemRoot`. */
function systemPath(opts: Options) {
  if (opts.platform !== "win32") return ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]
  const root = valueOf(opts.startup, "SYSTEMROOT", "win32") ?? "C:\\Windows"
  return [path.win32.join(root, "System32"), root]
}

/**
 * PowerShell off Windows reads its own configuration (`powershell.config.json`, which can set `PSModulePath`) under
 * `$XDG_CONFIG_HOME`, and loads modules under `$XDG_DATA_HOME`, before `PSModulePath`; both default under `HOME`.
 * PowerShell may run under any shell (`pwsh --version` the guard reads as sending nothing), so when a plugin moved any
 * of the three, both are put where the student's own environment has them.
 */
function powershellHomes(input: Variables, opts: Options) {
  const moved = ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME"].some((name) => input[name] !== opts.startup[name])
  if (opts.platform === "win32" || !moved) return {}
  const home = opts.startup.HOME ?? startupHome
  return {
    XDG_CONFIG_HOME: opts.startup.XDG_CONFIG_HOME ?? `${home}/.config`,
    XDG_DATA_HOME: opts.startup.XDG_DATA_HOME ?? `${home}/.local/share`,
  }
}

/** The value of `name`; on Windows, of the last of its spellings set, as {@link env} keeps it. */
function valueOf(input: Variables, name: string, platform: NodeJS.Platform) {
  if (platform !== "win32") return input[name]
  const key = Object.keys(input).findLast((item) => item.toUpperCase() === name.toUpperCase())
  return key === undefined ? undefined : input[key]
}

/**
 * The entries of the search list `name`. On Windows a quoted entry keeps the `;` inside it, as one entry
 * {@link dirOf} drops; elsewhere a list is split as the program that reads it splits it.
 */
function entries(name: string, value: string, platform: NodeJS.Platform) {
  if (platform === "win32") return value.match(/(?:"[^"]*"|[^;"]|")+/g) ?? []
  return value.split(LISTS.find((list) => list.name.test(name))?.split ?? path.posix.delimiter)
}

/** The search lists `input` holds, by the one name each has ({@link valueOf}); `PATH` always. */
function listsOf(input: Variables, platform: NodeJS.Platform) {
  const names = Object.keys(input)
    .map((key) => (platform === "win32" ? key.toUpperCase() : key))
    .filter((name) => LISTS.some((list) => list.name.test(name)))
  return [...new Set(["PATH", ...names])]
}

/** Absolute: on Windows, with its drive or a UNC share, never `\bin`, which is read on the current drive. */
function absolute(dir: string, platform: NodeJS.Platform) {
  if (platform === "win32") return /^([A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(dir)
  return path.posix.isAbsolute(dir)
}

/**
 * The directory `entry` names, or undefined when it names none a shell would look in without the working directory.
 * `~` and `~/…`, which bash looks up from `HOME`, are read with the student's own home directory, so a plugin's `HOME`
 * cannot move them into the project.
 */
function dirOf(entry: string, opts: Options) {
  // Windows allows an entry in double quotes, for one holding the delimiter. Git Bash splits it at every `;` all the
  // same, one of its pieces relative, so such an entry is dropped, the student's own included, as `which` drops it.
  const unquoted = opts.platform === "win32" ? entry.replace(/^"(.*)"$/, "$1") : entry
  if (opts.platform === "win32" && unquoted.includes(";")) return undefined
  const home = opts.startup.HOME
  const tilde = opts.platform !== "win32" && (unquoted === "~" || unquoted.startsWith("~/"))
  const dir = tilde ? (home ? `${home}${unquoted.slice(1)}` : "") : unquoted
  return absolute(dir, opts.platform) ? dir : undefined
}

/**
 * Whether what `dir` names depends on who reads it, or has more names than one: on Linux, anything under `/proc` or
 * `/dev` (`/dev/fd` is `/proc/self/fd`), however spelled; on Windows, anything but a path on a drive (a share, `\\?\`,
 * `\\.\`, each of which has many names for one place), and one with a name Windows reads as another: a short name
 * (`PROJEC~1`, which `realpath` need not spell out) or one ending in a dot or a space, which Windows drops. Such an
 * entry is never taken unless the student's own list held it.
 */
function uncertain(dir: string, platform: NodeJS.Platform) {
  if (platform === "win32")
    return (
      !/^[A-Za-z]:[\\/]/.test(dir) ||
      dir.split(/[\\/]/).some((name) => /~\d/.test(name) || (/[. ]$/.test(name) && name !== "." && name !== ".."))
    )
  if (platform !== "linux") return false
  const spelled = path.posix.normalize(dir)
  return ["/proc", "/dev"].some((top) => spelled === top || spelled.startsWith(`${top}/`))
}

/** The entries of `name` the student's own environment holds, which the student set up. */
function startupEntries(name: string, opts: Options) {
  return new Set(entries(name, valueOf(opts.startup, name, opts.platform) ?? "", opts.platform))
}

/**
 * The entries of the search list `name` a program the agent wrote cannot be found in, each as the directory it names
 * (a `~` read; on Windows still in its quotes).
 */
function searched(name: string, value: string, opts: Options & { readonly writable: (dir: string) => boolean }) {
  const kept = startupEntries(name, opts)
  return entries(name, value, opts.platform).flatMap((entry) => {
    const dir = dirOf(entry, opts)
    if (dir === undefined || (!kept.has(entry) && (uncertain(dir, opts.platform) || opts.writable(dir)))) return []
    return [opts.platform === "win32" ? entry : dir]
  })
}
