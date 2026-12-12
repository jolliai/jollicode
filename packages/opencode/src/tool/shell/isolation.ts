/**
 * WHAT THE BASH TOOL'S SHELL MAY RUN BEFORE THE COMMAND IT IS GIVEN: nothing the agent could have planted where the
 * shell reads it on its own.
 *
 * The egress guard reads a command's text and lets one it reads as sending nothing run, such as `ls -l`. A shell can
 * run other code first, and that code can replace the command:
 *
 * - The tool starts only a shell it knows how to start without its startup files ({@link known}); any other, such as
 *   tcsh or csh, which read `~/.tcshrc` or `~/.cshrc` for every `-c`, is replaced by bash or PowerShell.
 * - zsh reads `~/.zshenv` (or `$ZDOTDIR/.zshenv`) on every start, `zsh -c` included, so an alias or function there
 *   replaces any command. The tool starts zsh with `-f`, which reads no startup file but the root-owned `/etc/zshenv`.
 * - PowerShell runs its profiles for `-Command` unless started with `-NoProfile`, on every platform.
 * - bash runs the file `BASH_ENV` names when it runs `bash -c`, defines a function for each `BASH_FUNC_<name>%%`
 *   variable it inherits, and takes its options from `SHELLOPTS` and `BASHOPTS`: with `xtrace` on, it expands `PS4`,
 *   command substitutions included, before every command. All of them, and `BASH_XTRACEFD`, are removed unless Jolli
 *   Code started with the same value (as an HPC login's Lmod sets `BASH_ENV` and `BASH_FUNC_module%%`), as is every
 *   other variable below that runs code first: a plugin can add or change none of them. Built with
 *   `SSH_SOURCE_BASHRC` (Debian's, Ubuntu's and macOS's are), it also reads `~/.bashrc` when `SSH_CLIENT` is set and
 *   it takes itself for the top-level shell, as it does with no `SHLVL`, one it cannot parse, or one of 999 or more,
 *   which it resets to 1; so `SHLVL` is always 1. `ENV` is kept: no shell reads it when not interactive, and a project
 *   may use it as its own setting. So are variables that load code into a program (`LD_PRELOAD`, `GIT_CONFIG_*`): the
 *   agent cannot set Jolli Code's environment, and a plugin, which can, is not bounded by the guard anyway.
 * - A POSIX shell looks a program up along `PATH`, and an empty or relative entry is read from the working directory,
 *   so a `./ls` the agent wrote runs in place of `ls`; so is an empty `PATH`, and an unset one falls back to a default
 *   ending in `.`. Every such entry is removed, and so is an absolute one inside the project or the working directory,
 *   where the agent writes without asking, unless the `PATH` Jolli Code started with already held it: a virtual
 *   environment or a project `bin` the student set up stays. A `PATH` left with nothing gets the system's own
 *   directories. An entry starting `~`, which bash looks up from `HOME`, is read with the home directory Jolli Code
 *   started with.
 * - The guard reads as sending nothing only a closed set of programs: shell builtins, `ls`, `cat`, `grep`, `find`,
 *   `curl -q`, `wget --no-config`, and the version queries of `git` and of the shells its table names, GNU `parallel`
 *   (a Perl script) and PowerShell among them. Every search list those programs or their loaders read is read as
 *   `PATH` is ({@link LISTS}), and left out when nothing is left of it: an empty or relative entry there is the working
 *   directory too. A program the guard comes to read must have its own lists added here. Lists no such program reads,
 *   such as `PYTHONPATH` or `NODE_PATH`, are kept as the student set them. Perl's `PERL5OPT` and
 *   `PERL_USE_UNSAFE_INC`, which can make `parallel --version` load a module from the project, are removed, as are
 *   the .NET host's startup hooks and the runtime's profiler; and when a plugin moved `HOME` or an XDG home,
 *   PowerShell's configuration and module homes (`XDG_CONFIG_HOME`, `XDG_DATA_HOME`) are put where Jolli Code started,
 *   whatever the shell, as `pwsh --version` runs under any of them. A plugin that moved `HOME` into a sandbox so finds
 *   git's and npm's configuration written where the student's own is.
 * - An entry whose meaning depends on who reads it, or that has many names (on Linux anything a name or a link of it
 *   leads under `/proc` or `/dev`; on Windows a share, a `\\?\` path or a short name), is never taken unless Jolli
 *   Code started with it: Jolli Code cannot tell from its own process what the shell would find there. When the
 *   project or the working directory is itself named so, no entry is taken that Jolli Code did not start with.
 *
 * Programs in the directories the student's own `PATH` names are still found there, and the agent may be able to write
 * into some of them (an activated virtual environment, Homebrew's or nvm's); that is a known gap of the guard.
 *
 * The student's own `!` commands are not judged by the guard and read their startup files on purpose; they never
 * come here. The environment Jolli Code itself started with already holds what those files set up (the desktop
 * loads the student's login shell's environment before it starts), so `PATH` from nvm or Homebrew still applies.
 */

import { Effect, FileSystem } from "effect"
import nodeFs from "node:fs"
import os from "os"
import path from "path"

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

/** zsh, under its own name or another that starts with it: `zsh-5.9`, `zsh-static`, `zsh5`. */
const ZSH = /^zsh/

/**
 * The shells the tool starts without their startup files, beside zsh under any name; `sh`, dash and ksh read none for
 * `-c`. cmd stays though it looks in the working directory before `PATH`, so a `git.bat` the agent writes runs for
 * `git`: under cmd the guard reads every command but `cd` and `echo` (which cmd runs itself) as one it cannot read, so
 * none that a script could stand in for is ever taken as sending nothing. `NoDefaultCurrentDirectoryInExePath` is not
 * set, so a student's `build.bat` still runs from the project as cmd users expect. A shell by any other name (`rbash`,
 * `ksh93`, `mksh`, Alpine's `ash`) is replaced with bash, which the guard reads as the shell that runs the command:
 * rbash's restrictions are the student's, not something the guard relies on.
 */
const KNOWN = new Set(["bash", "sh", "dash", "ksh", "pwsh", "powershell", "cmd"])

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
 * The environment Jolli Code started with, taken once, before any plugin or tool could change it: its `PATH` and
 * the other search lists name what the student set up, and its `HOME` and `SystemRoot` are the student's own.
 */
export const startupEnv: NodeJS.ProcessEnv = { ...process.env }

/** The student's home directory as the system has it, for when Jolli Code started with no `HOME`. */
const startupHome = os.homedir()

interface Options {
  readonly platform: NodeJS.Platform
  /** The environment Jolli Code started with; {@link startupEnv} unless a test names another. */
  readonly startup?: NodeJS.ProcessEnv
}

/** Whether the tool can start the shell named `name` without its startup files; any other is replaced. */
export function known(name: string) {
  return ZSH.test(name) || KNOWN.has(name)
}

/**
 * The options that keep the shell named `name` from reading its startup files, in its own words: zsh and dash refuse
 * bash's. None for a shell that reads none for `-c`.
 */
export function quiet(name: string) {
  if (ZSH.test(name)) return ["-f"]
  if (name === "bash") return ["--noprofile", "--norc"]
  return []
}

/** The arguments that start `shell` on `command`, or undefined where Node's own `shell` option starts it as is. */
export function args(name: string, command: string) {
  if (ZSH.test(name)) return [...quiet(name), "-c", command]
  return undefined
}

/**
 * `input` without the variables that make a shell run code first, with `SHLVL` at 1, and with only those entries of
 * each search list a program the agent wrote cannot be found in: absolute, and either in the same list Jolli Code
 * started with or not a directory `writable` says the agent writes freely. `PATH` gets the system's own directories
 * when none is left; any other list is left out.
 */
export function env(
  input: NodeJS.ProcessEnv,
  opts: Options & { readonly writable: (dir: string) => boolean },
): NodeJS.ProcessEnv {
  // Windows reads a variable's name in any case: every spelling is one variable, and the last one set (a plugin's,
  // after Jolli Code's own) is the one it holds.
  const nameOf = (key: string) => (opts.platform === "win32" ? key.toUpperCase() : key)
  const lists = listsOf(input, opts.platform)
  const startup = opts.startup ?? startupEnv
  const kept = Object.entries(input).filter(([key, value]) => {
    const name = nameOf(key)
    const runsFirst = RUNS_FIRST.has(name) || RUNTIME.test(name) || EXPORTED_FUNCTION.test(name)
    // One the student started Jolli Code with is theirs, and no plugin's: kept as it is.
    if (runsFirst) return value !== undefined && valueOf(startup, key, opts.platform) === value
    return name !== "SHLVL" && !lists.includes(name)
  })
  const keyOf = (name: string) => Object.keys(input).findLast((key) => nameOf(key) === nameOf(name)) ?? name
  const filtered = lists.flatMap((name) => {
    const dirs = searched(name, valueOf(input, name, opts.platform) ?? "", opts)
    // An empty `PATH` is the working directory to a shell, and none at all its default, which ends in `.`.
    const delimiter = opts.platform === "win32" ? path.win32.delimiter : path.posix.delimiter
    if (dirs.length > 0) return [[keyOf(name), dirs.join(delimiter)] as const]
    if (name !== "PATH") return []
    // The system's own directories, never the working directory; on Windows those of the `SystemRoot` Jolli Code
    // started with, which no plugin can point elsewhere.
    const root = valueOf(opts.startup ?? startupEnv, "SYSTEMROOT", "win32") ?? "C:\\Windows"
    const system =
      opts.platform === "win32" ? [path.win32.join(root, "System32"), root] : ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]
    return [[keyOf(name), system.join(delimiter)] as const]
  })
  return {
    ...Object.fromEntries(kept),
    ...Object.fromEntries(filtered),
    ...powershellHomes(input, opts),
    [keyOf("SHLVL")]: "1",
  }
}

/**
 * PowerShell off Windows reads its own configuration (`powershell.config.json`, which can set `PSModulePath`) under
 * `$XDG_CONFIG_HOME`, and loads modules under `$XDG_DATA_HOME`, before `PSModulePath`; both default under `HOME`.
 * PowerShell may run under any shell (`pwsh --version` the guard reads as sending nothing), so when a plugin moved any
 * of the three, both are put where Jolli Code started.
 */
function powershellHomes(input: NodeJS.ProcessEnv, opts: Options) {
  const startup = opts.startup ?? startupEnv
  const moved = ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME"].some((name) => input[name] !== startup[name])
  if (opts.platform === "win32" || !moved) return {}
  const home = startup.HOME ?? startupHome
  return {
    XDG_CONFIG_HOME: startup.XDG_CONFIG_HOME ?? `${home}/.config`,
    XDG_DATA_HOME: startup.XDG_DATA_HOME ?? `${home}/.local/share`,
  }
}

/**
 * The absolute entries of `input`'s search lists whether the agent writes in decides: those not in the same list Jolli
 * Code started with. {@link isolate} reads each through its links before {@link env} asks about it.
 */
export function checked(input: NodeJS.ProcessEnv, opts: Options) {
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
 * `..` away first, after), one name at a time:
 * each link by its own target, so a link whose target does not exist yet is followed all the same, and `realpath`
 * (which folds `..` away first, and reads `/proc/self/cwd` as Jolli Code's own) only for a name that is no link. A
 * name that does not exist, or cannot be read, is kept as it is. Undefined once any name on the way is
 * {@link uncertain}, or after more links than the kernel follows.
 */
export function real(
  fs: FileSystem.FileSystem,
  file: string,
  platform: NodeJS.Platform,
): Effect.Effect<string | undefined> {
  const paths = platform === "win32" ? path.win32 : path.posix
  // Windows folds `..` away by the words before it reads a single name, so a junction before one is never followed.
  const spelled = platform === "win32" ? path.win32.normalize(file) : file
  const root = paths.parse(spelled).root
  return walk(fs, root, namesOf(spelled, root, platform), paths, platform, 0)
}

function namesOf(file: string, root: string, platform: NodeJS.Platform) {
  return file
    .slice(root.length)
    .split(platform === "win32" ? /[\\/]+/ : /\/+/)
    .filter((name) => name !== "" && name !== ".")
}

function walk(
  fs: FileSystem.FileSystem,
  dir: string,
  names: ReadonlyArray<string>,
  paths: typeof path.posix,
  platform: NodeJS.Platform,
  links: number,
): Effect.Effect<string | undefined> {
  const [name, ...rest] = names
  if (name === undefined) return Effect.succeed(dir)
  if (name === "..") return walk(fs, paths.dirname(dir), rest, paths, platform, links)
  const next = paths.join(dir, name)
  if (uncertain(next, platform)) return Effect.succeed(undefined)
  return fs.readLink(next).pipe(
    Effect.matchEffect({
      // A link is followed by its own words, never by `realpath`, which reads `/proc/self/cwd` as Jolli Code's own.
      onSuccess: (target) => {
        if (links >= MAX_LINKS) return Effect.succeed(undefined)
        const root = paths.parse(target).root
        return walk(
          fs,
          paths.isAbsolute(target) ? root : dir,
          [...namesOf(target, root, platform), ...rest],
          paths,
          platform,
          links + 1,
        )
      },
      // Not a link, or not there: `realpath` only spells its own name as the file system does (its case, a long name).
      onFailure: () =>
        fs.realPath(next).pipe(
          Effect.catch(() => Effect.succeed(next)),
          Effect.flatMap((resolved) =>
            uncertain(resolved, platform)
              ? Effect.succeed(undefined)
              : walk(fs, resolved, rest, paths, platform, links),
          ),
        ),
    }),
  )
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

/**
 * {@link env} for the shell tool: the `PATH` entries inside `roots` (the project, its worktree, the working
 * directory) are those the agent writes freely, each read through its links first.
 */
export const isolate = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  input: NodeJS.ProcessEnv,
  opts: Options & { readonly roots: ReadonlyArray<string> },
) {
  // Each root as the operating system spells it, and as it was given: a drive `subst` made (`P:` for `C:\\proj`) is
  // spelled out by the one and kept by the other, as a plugin may name it either way.
  const roots = yield* Effect.forEach(opts.roots, (root) =>
    canonicalRoot(root).pipe(
      Effect.flatMap((spelled) =>
        Effect.forEach([...new Set([spelled, root])], (each) => real(fs, each, opts.platform)),
      ),
      Effect.map((spellings) => spellings.filter((each) => each !== undefined)),
    ),
  )
  const reals = new Map(
    yield* Effect.forEach(checked(input, opts), (dir) =>
      real(fs, dir, opts.platform).pipe(Effect.map((resolved) => [dir, resolved] as const)),
    ),
  )
  // A directory whose links lead somewhere uncertain is taken for one the agent writes in. A root uncertain in every
  // spelling is passed over on Linux, as every entry that reaches it is uncertain too (`TMPDIR=/dev/shm`). On Windows
  // (a short name {@link canonicalRoot} could not spell out) nothing can be told inside it or not, so every entry is.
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
 * `root` as the operating system spells it, for {@link isolate}: on Windows the native `realpath` spells out a short
 * name (`C:\\Users\\JOHNSM~1`, as `%TEMP%` often is), which {@link real} would only find uncertain. As it is, when it
 * cannot be read.
 */
function canonicalRoot(root: string) {
  return Effect.try({ try: () => nodeFs.realpathSync.native(root), catch: () => root }).pipe(
    Effect.catch(() => Effect.succeed(root)),
  )
}

/** The value of `name`; on Windows, of the last of its spellings set, as {@link env} keeps it. */
function valueOf(input: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform) {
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
function listsOf(input: NodeJS.ProcessEnv, platform: NodeJS.Platform) {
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
 * `~` and `~/…`, which bash looks up from `HOME`, are read with the home directory Jolli Code started with, so a
 * plugin's `HOME` cannot move them into the project.
 */
function dirOf(entry: string, opts: Options) {
  // Windows allows an entry in double quotes, for one holding the delimiter. Git Bash splits it at every `;` all the
  // same, one of its pieces relative, so such an entry is dropped, the student's own included, as `which` drops it.
  const unquoted = opts.platform === "win32" ? entry.replace(/^"(.*)"$/, "$1") : entry
  if (opts.platform === "win32" && unquoted.includes(";")) return undefined
  const home = (opts.startup ?? startupEnv).HOME
  const tilde = opts.platform !== "win32" && (unquoted === "~" || unquoted.startsWith("~/"))
  const dir = tilde ? (home ? `${home}${unquoted.slice(1)}` : "") : unquoted
  return absolute(dir, opts.platform) ? dir : undefined
}

/**
 * Whether what `dir` names depends on who reads it, or has more names than one: on Linux, anything under `/proc` or
 * `/dev` (`/dev/fd` is `/proc/self/fd`), however spelled; on Windows, anything but a path on a drive (a share, `\\?\`,
 * `\\.\`, each of which has many names for one place), and one with a name Windows reads as another: a short name
 * (`PROJEC~1`, which `realpath` need not spell out) or one ending in a dot or a space, which Windows drops. Such an
 * entry is never taken unless Jolli Code started with it.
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

/** The entries of `name` Jolli Code started with, which the student set up. */
function startupEntries(name: string, opts: Options) {
  return new Set(entries(name, valueOf(opts.startup ?? startupEnv, name, opts.platform) ?? "", opts.platform))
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

export * as ShellIsolation from "./isolation"
