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
 *   other variable below that runs code first: a plugin can add or change none of them. One that names a file by a
 *   relative path is removed even then ({@link fromCwd}), as it is read from the working directory, and so is one that
 *   names a path the agent can write ({@link named}), judged as a `PATH` entry a plugin adds is. Built with
 *   `SSH_SOURCE_BASHRC` (Debian's, Ubuntu's and macOS's are), bash also reads `~/.bashrc` when `SSH_CLIENT` is set and
 *   it takes itself for the top-level shell, as it does with no `SHLVL`, one it cannot parse, or one of 999 or more,
 *   which it resets to 1; so `SHLVL` is always 1. `ENV` is kept: no shell reads it when not interactive, and a project
 *   may use it as its own setting. So are variables that load code into a program (`LD_PRELOAD`, `GIT_CONFIG_*`): the
 *   agent cannot set Jolli Code's environment, and a plugin, which can, is not bounded by the guard anyway. Only a
 *   library to preload that the agent can write is left out ({@link PRELOADS}).
 * - A POSIX shell looks a program up along `PATH`, and an empty or relative entry is read from the working directory,
 *   so a `./ls` the agent wrote runs in place of `ls`; so is an empty `PATH`, and an unset one falls back to a default
 *   ending in `.`. Every such entry is removed, and so is an absolute one inside the project or the working directory,
 *   where the agent writes without asking, unless the `PATH` Jolli Code started with already held it: a virtual
 *   environment or a project `bin` the student set up stays. A `PATH` left with nothing gets the system's own
 *   directories. An entry starting `~`, which bash looks up from `HOME`, is read with the home directory Jolli Code
 *   started with.
 * - The guard reads as sending nothing only a closed set of programs: shell builtins, `ls`, `cat`, `grep`, `find`,
 *   `curl -q`, `wget --no-config`, and the version queries of `git` and of the shells its table names, GNU `parallel`
 *   (a Perl script) and PowerShell among them. Every search list those programs or their loaders read is read as `PATH`
 *   is ({@link LISTS}), but for keeping what Jolli Code started with inside the project ({@link startupEntries}), and
 *   left out when nothing is left of it: an empty or relative entry there is the working directory too. ksh's `FPATH`,
 *   where it looks for a function when `PATH` has no such program, is one of them. What OpenSSL loads code from
 *   (`OPENSSL_CONF` and the rest), which `curl` reads, is removed as `BASH_ENV` is, and so is the student's own
 *   configuration unless it is outside the project and holds only what {@link inertOpenssl} knows. A program the guard
 *   comes to read must have its own lists added here. Lists no such program reads, such as `PYTHONPATH` or `NODE_PATH`,
 *   are kept as the student set them. Perl's `PERL5OPT` and `PERL_USE_UNSAFE_INC`, which can make `parallel --version`
 *   load a module from the project, are removed, as are the .NET host's startup hooks and what else loads code as .NET
 *   starts ({@link RUNTIME}); and when a plugin moved `HOME` or an XDG home, PowerShell's configuration and module
 *   homes (`XDG_CONFIG_HOME`, `XDG_DATA_HOME`) are put where Jolli Code started, whatever the shell, as
 *   `pwsh --version` runs under any of them. A plugin that moved `HOME` into a sandbox so finds git's and npm's
 *   configuration written where the student's own is.
 * - An entry whose meaning depends on who reads it, or that has many names (on Linux anything a name or a link of it
 *   leads under `/proc` or `/dev`; on Windows a share, a `\\?\` path or a short name), is never taken unless the `PATH`
 *   Jolli Code started with held it: Jolli Code cannot tell from its own process what the shell would find there. When
 *   the project or the working directory is itself named so, no other entry is taken. So is an entry on macOS that is
 *   not there yet and has another spelling ({@link respelled}), and one on a Windows drive that is mapped or not there,
 *   which the agent can map onto the project ({@link fixedDrive}). On Linux a directory is known by its device and
 *   inode too, as the project may be where case is ignored ({@link keys}).
 * - An entry is judged when the command starts, but the agent can change later what it leads to: one that passes
 *   through any name the agent can replace, such as a link in the project that leads out of it, is not taken either.
 * - Every entry and variable removed leaves a debug line in the log.
 *
 * Accepted, as `~/.local/bin` is below: PowerShell reads the student's own `powershell.config.json` and loads modules
 * from their own module directory, which `-NoProfile` does not stop and no option turns off without the student's
 * modules; the agent can write both with a shell command.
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
import { promisify } from "node:util"

/**
 * Variables from which a shell takes code to run, or options that make it run some, before the command; Perl's
 * options and its unsafe `@INC`, from which `parallel --version` would load a module out of the project (`-Ilib -Mx`,
 * or `.`) before it reads `--version`; and the .NET host's startup hooks and extra dependencies, from which PowerShell
 * (the shell, or `pwsh --version`) would load an assembly out of the project as it starts; and OpenSSL's configuration
 * and module directories, from which `curl` would load a library; see also {@link RUNTIME}.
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
  "OPENSSL_CONF",
  "OPENSSL_CONF_INCLUDE",
  "OPENSSL_ENGINES",
  "OPENSSL_MODULES",
])

/**
 * What else loads a library or an assembly as .NET starts, each name as .NET spells it and in upper case, as Windows is
 * matched here: the runtimes' profiler settings (`CORECLR_PROFILER_PATH_64` for .NET, which .NET 11 reads as
 * `DOTNET_PROFILER_PATH_64` first, `COR_PROFILER_PATH` for the .NET Framework that Windows PowerShell runs on); the
 * garbage collector `DOTNET_GCPath` or `DOTNET_GCName` names, and the sockets `DOTNET_DiagnosticPorts` does, where who
 * answers can have a profiler loaded (`COMPlus_` is the older prefix of these three); the directories of assemblies
 * `DOTNET_SHARED_STORE` and `CORE_SERVICING` name; and `DOTNET_ROOT`, from which a PowerShell installed as a .NET tool,
 * or any program .NET built, loads its runtime. The `dotnet` command never reads that one: it loads the runtime beside
 * itself. `DOTNET_JitName` and `DOTNET_AltJitName` are not here: .NET 6 to 10 look for both beside the runtime, and
 * refuse one with a `/` in it, or on Windows a `\` or a `:` (`ValidateJitName` in the runtime's `vm/codeman.cpp`, since
 * 9 `ValidateModuleName` in `utilcode/util.cpp`).
 *
 * Accepted: a .NET program also opens a diagnostic port of its own in the temporary directory, where a program of the
 * agent's that already runs can have a profiler loaded. Turning that off (`DOTNET_EnableDiagnostics=0`) would keep
 * `dotnet-trace`, `dotnet-counters` and `dotnet-dump` from every program this tool starts.
 */
const RUNTIME =
  /^(CORECLR_|COR_|DOTNET_(ROOT|PROFILER|ENABLE_PROFILING|(ENABLE_)?NOTIFICATION_PROFILERS|SHARED_STORE$)|(DOTNET|COMPlus|COMPLUS)_(GCPath|GCPATH|GCName|GCNAME|DiagnosticPorts|DIAGNOSTICPORTS)$|CORE_SERVICING$)/

/** Those of the variables above whose whole value is the path of one file or directory. */
const ONE_PATH =
  /^(BASH_ENV|DOTNET_ROOT.*|(CORECLR|COR|DOTNET)_PROFILER_PATH.*|(DOTNET|COMPlus|COMPLUS)_(GCPath|GCPATH)|CORE_SERVICING|OPENSSL_.*)$/

/** Those whose value is a list of paths, split at the platform's delimiter. */
const MANY_PATHS = /^DOTNET_(STARTUP_HOOKS|ADDITIONAL_DEPS|SHARED_STORE)$/

/** Those whose value is a list of `path={guid}`, split at `;` on every platform, whatever ends the name (`_64`). */
const PROFILER_LIST = /^(CORECLR|DOTNET)_NOTIFICATION_PROFILERS/

/** The one never kept, wherever its sockets or pipes are: one that is not there yet is any program's to make first. */
const PORTS = /^(DOTNET|COMPlus|COMPLUS)_(DiagnosticPorts|DIAGNOSTICPORTS)$/

/** The one whose value is a file looked for beside the runtime, which up to .NET 8 may leave that directory (`../`). */
const GC_NAME = /^(DOTNET|COMPlus|COMPLUS)_(GCName|GCNAME)$/

/**
 * The options in `PERL5OPT`, each with or without its `-` as Perl reads them, that load nothing from the working
 * directory: a warning or taint switch, a pragma that only changes how code is read, and a directory to look in, which
 * must be absolute. Any other is not taken: a module may look in the working directory on its own (`-Mblib`), or add
 * what it is given to `@INC` (`-Mlocal::lib=perl5`).
 */
const PERL_OPTION = /^(-?[wWUtT]|-?[mM]-?(strict|warnings|utf8)|-?(?<flag>I|[mM]lib=)(?<dirs>.+))?$/

/**
 * The lists of libraries a loader puts into every program. The agent cannot set them, so they are kept, but for a file
 * it can write: one read from the working directory, or one in a directory of its own, whoever set it. A bare name
 * glibc looks up in the library directories, dyld in the working directory too. `$ORIGIN` for the one and
 * `@loader_path` for the other are where a program is, and each reads the other's as a directory of that name.
 */
const PRELOADS: Readonly<Record<string, { readonly split: RegExp; readonly elsewhere: RegExp }>> = {
  LD_PRELOAD: { split: /[: ]+/, elsewhere: /^([^/]+$|\$ORIGIN\b|\$\{ORIGIN\})/ },
  LD_AUDIT: { split: /:+/, elsewhere: /^([^/]+$|\$ORIGIN\b|\$\{ORIGIN\})/ },
  DYLD_INSERT_LIBRARIES: { split: /:+/, elsewhere: /^@(loader|executable)_path\// },
}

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
 * modules; glibc's libraries (split at `;` too), conversion modules and locales; every list of macOS's `dyld`;
 * Perl's modules, which `parallel --version` loads first; and ksh's functions. Each name is matched as it is written,
 * and in any case on Windows only ({@link listsOf}): elsewhere `path` is another variable, which no shell reads as
 * `PATH`.
 */
const LISTS: ReadonlyArray<{ readonly name: RegExp; readonly split?: RegExp }> = [
  { name: /^PATH$/ },
  { name: /^PSModulePath$/ },
  { name: /^LD_LIBRARY_PATH$/, split: /[:;]/ },
  { name: /^(GCONV_PATH|LOCPATH)$/ },
  { name: /^DYLD_\w*PATH$/ },
  { name: /^(PERL5LIB|PERLLIB)$/ },
  { name: /^FPATH$/ },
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
 * each search list a program the agent wrote cannot be found in: absolute, and either in the `PATH` Jolli Code
 * started with or not a directory `writable` says the agent writes freely. `PATH` gets the system's own directories
 * when none is left; any other list is left out.
 */
export function env(
  input: NodeJS.ProcessEnv,
  opts: Options & { readonly writable: (dir: string) => boolean },
): NodeJS.ProcessEnv {
  // Windows reads a variable's name in any case: every spelling is one variable, and the last one set (a plugin's,
  // after Jolli Code's own) is the one it holds.
  const nameOf = (key: string) => spelledAs(key, opts.platform)
  const lists = listsOf(input, opts.platform)
  const startup = opts.startup ?? startupEnv
  const kept = Object.entries(input).filter(([key, value]) => {
    const name = nameOf(key)
    const runsFirst = RUNS_FIRST.has(name) || RUNTIME.test(name) || EXPORTED_FUNCTION.test(name)
    // One the student started Jolli Code with is theirs, and no plugin's: kept as it is, unless the agent can write
    // what it names.
    if (runsFirst)
      return (
        value !== undefined &&
        !PORTS.test(name) &&
        valueOf(startup, key, opts.platform) === value &&
        !fromCwd(name, value, opts.platform) &&
        !named(name, value, opts.platform).some(opts.writable)
      )
    return name !== "SHLVL" && !lists.includes(name)
  })
  const keyOf = (name: string) => Object.keys(input).findLast((key) => nameOf(key) === nameOf(name)) ?? name
  const filtered = lists.flatMap((name) => {
    const dirs = judge(name, valueOf(input, name, opts.platform) ?? "", opts).flatMap((item) => item.kept ?? [])
    // An empty `PATH` is the working directory to a shell, and none at all its default, which ends in `.`.
    const delimiter = delimiterOf(opts.platform)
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
    ...Object.fromEntries(kept.flatMap(([key, value]) => preloaded(key, value, opts))),
    ...Object.fromEntries(filtered),
    ...powershellHomes(input, opts),
    [keyOf("SHLVL")]: "1",
  }
}

/**
 * Whether the variable `name`, one that runs code first, may name by `value` something read from the working directory:
 * a relative path, or one bash would still expand (`$HOME/.bashenv`, `/$PWD/.bashenv`); any option of Perl's but those
 * {@link PERL_OPTION} knows; the `.` that `PERL_USE_UNSAFE_INC=1` puts in `@INC`; or a {@link GC_NAME} with a directory
 * in it, which leads from wherever the runtime is.
 */
function fromCwd(name: string, value: string, platform: NodeJS.Platform) {
  if (name === "PERL_USE_UNSAFE_INC") return value === "1"
  if (name === "PERL5OPT" && value.split(/\s+/).some((option) => !PERL_OPTION.test(option))) return true
  if (name === "BASH_ENV" && /[$`]/.test(value)) return true
  if (GC_NAME.test(name) && /[\\/]/.test(value)) return true
  return named(name, value, platform).some((file) => !absolute(file, platform))
}

/**
 * The files and directories the variable `name`, one that runs code first, names by `value`; none for a variable that
 * names no file, and none for `/dev/null`, a common way to have none, which Linux would find {@link uncertain}.
 */
function named(name: string, value: string, platform: NodeJS.Platform): string[] {
  if (name === "PERL5OPT")
    return value.split(/\s+/).flatMap((option) => {
      const groups = option.match(PERL_OPTION)?.groups
      if (!groups?.dirs) return []
      // `-Mlib=` splits what it is given at commas; `-I` does not, and its pieces are asked about to be safe.
      return [...(groups.flag === "I" ? [groups.dirs] : []), ...groups.dirs.split(",")]
    })
  if (platform === "win32" && name === "BASH_ENV" && /^\/(?!\/)/.test(value)) return gitBash(value)
  const files = ONE_PATH.test(name)
    ? [value]
    : MANY_PATHS.test(name)
      ? value.split(delimiterOf(platform))
      : PROFILER_LIST.test(name)
        ? // .NET skips any `=` before the path.
          value.split(";").map((item) => item.replace(/^=+/, "").replace(/=.*$/, ""))
        : []
  return files.filter((file) => file !== "" && (platform === "win32" || file !== "/dev/null"))
}

/**
 * What Git Bash reads the absolute `file` as: `/c/proj` is on a drive, and `/etc` and `/usr` are in the directory bash
 * itself is installed in (MSYS2's and Cygwin's too), so none is named: whoever can write there can replace bash. Any
 * other is left as it is, which Windows does not read as absolute: `/tmp` is the student's temporary directory, and
 * `/proc/self/cwd` the working directory. So is one with a backslash, which makes Git Bash read the whole of it as a
 * Windows path: `/usr/..\proj` is on the drive of the working directory.
 */
function gitBash(file: string) {
  if (file.includes("\\")) return [file]
  const folded = path.posix.normalize(file)
  if (/^\/(etc|usr)\//.test(folded)) return []
  return [folded.replace(/^\/([A-Za-z])\//, "$1:/")]
}

/** The libraries the variable `key` of `input` preloads, when it is one of {@link PRELOADS}. */
function preloads(input: NodeJS.ProcessEnv, key: string, platform: NodeJS.Platform) {
  if (platform === "win32" || !Object.hasOwn(PRELOADS, key)) return []
  return (input[key] ?? "").split(PRELOADS[key].split).filter((file) => file !== "")
}

/** The variable `key` without the libraries the agent can write, if it is one of {@link PRELOADS}. */
function preloaded(
  key: string,
  value: string | undefined,
  opts: Options & { readonly writable: (file: string) => boolean },
) {
  const files = preloads({ [key]: value }, key, opts.platform)
  const kept = files.filter((file) =>
    file.startsWith("/") ? !opts.writable(file) : PRELOADS[key].elsewhere.test(file),
  )
  if (kept.length === files.length) return [[key, value] as const]
  return kept.length === 0 ? [] : [[key, kept.join(":")] as const]
}

/** As large as an OpenSSL configuration is read here. */
const MAX_CONF_BYTES = 1024 * 1024

/**
 * The modules of a configuration every OpenSSL since 1.1.1 has built in, none of which loads code from a file. LibreSSL
 * does not know them all and would load the rest by name, but macOS's (3.3.6) is built without loading any ("DSO support
 * routines: functionality not supported"), and elsewhere `dlopen` looks for a name without a `/` in the library
 * directories alone.
 */
const OPENSSL_MODULES = /^(ssl_conf|alg_section|oid_section|stbl_section)$/

/** The TLS settings `ssl_conf` may make that name no file, in any case as OpenSSL reads them. */
const OPENSSL_TLS =
  /^(Options|Protocol|MinProtocol|MaxProtocol|CipherString|Ciphersuites|Curves|Groups|(Client)?SignatureAlgorithms|RecordPadding|NumTickets|VerifyMode)$/i

/**
 * Whether the OpenSSL configuration `text` can make a program neither read another file nor load code. Only a closed
 * set of what one may hold is taken, as OpenSSL reads the rest in more ways than can be followed here, and not the same
 * in every version: `.include` and `.pragma` have several spellings, a module it does not know is loaded as a library
 * by its name or its `path`, and so is `providers` by 1.1.1, on macOS from the working directory. A section named by
 * a variable is not taken either, as the command can set `$ENV::NAME`. A
 * program may look for a setting of its own before `openssl_conf` (Node.js reads `nodejs_conf`), so every setting
 * outside a section that names one is taken for it. With none, nothing is set up, and only a program told to reads the
 * rest (`openssl req`).
 */
export function inertOpenssl(text: string) {
  const lines = text.split(/\r?\n/).map((line) => line.replace(/#.*$/, "").trim())
  // A directive, or a line that goes on in the next and may spell one.
  if (text.includes("\0") || /\\[^\S\n]*$/m.test(text) || lines.some((line) => line.startsWith("."))) return false
  const settings = settingsOf(lines)
  // Only plain names: OpenSSL reads one through its quotes and escapes, takes one word of several for a section, and
  // finds a directive behind a section too (`x::.include = extra.cnf`).
  if (settings.some((item) => !/^\w[\w.-]*$/.test(item.name) || !/^[\w.-]+$/.test(item.section))) return false
  const sections = new Set(settings.map((item) => item.section))
  const setUp = settings
    .filter(
      (item) =>
        item.name === "openssl_conf" ||
        // A list of names for `openssl req` and the like is no section to set up, and a section's name has no `/`.
        (item.section === "default" &&
          item.name !== "oid_section" &&
          (sections.has(item.value) || (/["'`\\$]/.test(item.value) && !item.value.includes("/")))),
    )
    .map((item) => item.value)
  if (setUp.length === 0) return true
  const modules = settings.filter((item) => setUp.includes(item.section))
  // `ssl_conf` names a section that names one for each program, or `system_default` for all.
  const programs = modules.filter((item) => item.name === "ssl_conf").map((item) => item.value)
  const tls = settings.filter((item) => programs.includes(item.section)).map((item) => item.value)
  return (
    [...setUp, ...programs, ...tls].every((section) => /^\w+$/.test(section)) &&
    settings.every((item) => item.name !== "path") &&
    modules.every((item) => OPENSSL_MODULES.test(item.name)) &&
    // OpenSSL passes over what comes before the first dot of a name, there to tell two of one name apart.
    settings.every((item) => !tls.includes(item.section) || OPENSSL_TLS.test(item.name.replace(/^[^.]*\./, "")))
  )
}

/** Each `name = value` of an OpenSSL configuration's `lines`, with the section it is in, empty when that is unclear. */
function settingsOf(lines: ReadonlyArray<string>) {
  const found: Array<{ readonly section: string; readonly name: string; readonly value: string }> = []
  let current = "default"
  for (const line of lines) {
    if (line === "") continue
    if (line.startsWith("[")) {
      current = line.match(/^\[\s*(.*?)\s*\]$/)?.[1] ?? ""
      continue
    }
    const equals = Math.max(line.indexOf("="), 0)
    const key = line.slice(0, equals).trim()
    // `section::name` names a section of its own.
    const [, section, name] = key.match(/^(.*?)::(.*)$/) ?? ["", current, key]
    found.push({ section, name, value: line.slice(equals + 1).trim() })
  }
  return found
}

function delimiterOf(platform: NodeJS.Platform) {
  return platform === "win32" ? path.win32.delimiter : path.posix.delimiter
}

/**
 * PowerShell off Windows reads its own configuration (`powershell.config.json`, which can set `PSModulePath`) under
 * `$XDG_CONFIG_HOME`, and loads modules under `$XDG_DATA_HOME`, before `PSModulePath`; both default under `HOME`.
 * PowerShell may run under any shell (`pwsh --version` the guard reads as sending nothing), so when a plugin moved any
 * of the three, or one is relative and so read from the working directory, both are put where Jolli Code started; what
 * was relative there is left out, as the XDG specification asks.
 */
function powershellHomes(input: NodeJS.ProcessEnv, opts: Options) {
  const startup = opts.startup ?? startupEnv
  const fixed = (dir: string | undefined) => (dir && path.posix.isAbsolute(dir) ? dir : undefined)
  const moved = ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME"].some(
    (name) => input[name] !== startup[name] || (input[name] && !fixed(input[name])),
  )
  if (opts.platform === "win32" || !moved) return {}
  // With no absolute home at all, a place only the computer's owner can write.
  const home = fixed(startup.HOME) ?? fixed(startupHome) ?? ""
  return {
    XDG_CONFIG_HOME: fixed(startup.XDG_CONFIG_HOME) ?? `${home}/.config`,
    XDG_DATA_HOME: fixed(startup.XDG_DATA_HOME) ?? `${home}/.local/share`,
  }
}

/**
 * What whether the agent writes there decides about, each an absolute path: the entries of `input`'s search lists, but
 * those `PATH` had when Jolli Code started, the libraries it preloads, and what its variables that run code
 * first name. {@link isolate} reads each through its links before {@link env} asks about it.
 */
export function checked(input: NodeJS.ProcessEnv, opts: Options) {
  const files = Object.entries(input).flatMap(([key, value]) => [
    ...preloads(input, key, opts.platform),
    ...named(spelledAs(key, opts.platform), value ?? "", opts.platform),
  ])
  const dirs = listsOf(input, opts.platform).flatMap((name) => {
    const kept = startupEntries(name, opts)
    return entries(name, valueOf(input, name, opts.platform) ?? "", opts.platform)
      .filter((entry) => !kept.has(entry))
      .flatMap((entry) => {
        const dir = dirOf(entry, opts)
        return dir === undefined ? [] : [dir]
      })
  })
  return [...dirs, ...files.filter((file) => absolute(file, opts.platform))]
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
  return trail(fs, file, platform).pipe(Effect.map((found) => found?.dir))
}

/** What {@link real} reads `file` as, and every directory a name was looked up in on the way there. */
interface Trail {
  readonly dir: string
  readonly through: ReadonlyArray<string>
}

function trail(fs: FileSystem.FileSystem, file: string, platform: NodeJS.Platform): Effect.Effect<Trail | undefined> {
  const paths = platform === "win32" ? path.win32 : path.posix
  // Windows folds `..` away by the words before it reads a single name, so a junction before one is never followed.
  const spelled = platform === "win32" ? path.win32.normalize(file) : file
  const root = paths.parse(spelled).root
  return walk(fs, { dir: root, through: [] }, namesOf(spelled, root, platform), paths, platform, 0)
}

function namesOf(file: string, root: string, platform: NodeJS.Platform) {
  return file
    .slice(root.length)
    .split(platform === "win32" ? /[\\/]+/ : /\/+/)
    .filter((name) => name !== "" && name !== ".")
}

function walk(
  fs: FileSystem.FileSystem,
  at: Trail,
  names: ReadonlyArray<string>,
  paths: typeof path.posix,
  platform: NodeJS.Platform,
  links: number,
): Effect.Effect<Trail | undefined> {
  const [name, ...rest] = names
  if (name === undefined) return Effect.succeed(respelled(at.dir, platform) ? undefined : at)
  if (name === "..") return walk(fs, { ...at, dir: paths.dirname(at.dir) }, rest, paths, platform, links)
  const next = paths.join(at.dir, name)
  const through = [...at.through, at.dir]
  if (uncertain(next, platform)) return Effect.succeed(undefined)
  return fs.readLink(next).pipe(
    Effect.matchEffect({
      // A link is followed by its own words, never by `realpath`, which reads `/proc/self/cwd` as Jolli Code's own.
      onSuccess: (target) => {
        if (links >= MAX_LINKS) return Effect.succeed(undefined)
        const root = paths.parse(target).root
        return walk(
          fs,
          { dir: paths.isAbsolute(target) ? root : at.dir, through },
          [...namesOf(target, root, platform), ...rest],
          paths,
          platform,
          links + 1,
        )
      },
      // Not a link, or not there: `realpath` only spells its own name as the file system does (its case, a long name).
      onFailure: () =>
        fs.realPath(next).pipe(
          // On macOS only a name that is there is spelled one way: `é` can be written as one character or as two.
          Effect.catch(() => Effect.succeed(platform === "darwin" && /[^\x00-\x7f]/.test(name) ? undefined : next)),
          Effect.flatMap((resolved) =>
            resolved === undefined || uncertain(resolved, platform)
              ? Effect.succeed(undefined)
              : walk(fs, { dir: resolved, through }, rest, paths, platform, links),
          ),
        ),
    }),
  )
}

/**
 * Whether `dir`, read through its links, is still spelled through macOS's data volume: `realpath` reads
 * `/System/Volumes/Data/Users` as `/Users`, but cannot for a directory that is not there yet.
 */
function respelled(dir: string, platform: NodeJS.Platform) {
  return platform === "darwin" && within(dir, ["/System/Volumes/Data"], platform)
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
 * {@link env} for the shell tool: the `PATH` entries inside `roots` (the project, its worktree) are those the agent
 * writes freely, each read through its links first, and so are those that pass through a name in one of them, which the
 * agent can replace later. `cwd`, the command's working directory, is a root too, unless the student's home lies in it
 * (`/`, or the home itself): that would take in every directory a plugin could name, and says nothing about where the
 * agent writes.
 */
export const isolate = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  input: NodeJS.ProcessEnv,
  opts: Options & {
    readonly roots: ReadonlyArray<string>
    readonly cwd?: string
    /** The operating system's own `realpath`, unless a test names another. */
    readonly native?: (file: string) => Promise<string>
    /** What tells one directory from another, {@link identity} unless a test names another. */
    readonly identify?: (dir: string) => Promise<string | undefined>
  },
) {
  const native = opts.native ?? promisify(nodeFs.realpath.native)
  // Each root as the operating system spells it, and as it was given: a drive `subst` made (`P:` for `C:\\proj`) is
  // spelled out by the one and kept by the other, as a plugin may name it either way. On Windows a short name
  // (`C:\\Users\\JOHNSM~1`, as `%TEMP%` often is), which {@link real} would only find uncertain, is spelled out too.
  const spellings = (root: string) =>
    spelledOut(root, native, opts.platform).pipe(
      Effect.flatMap((spelled) =>
        Effect.forEach([...new Set([spelled, root])], (each) => real(fs, each, opts.platform)),
      ),
      Effect.map((found) => found.filter((each) => each !== undefined)),
    )
  const cwd = opts.cwd === undefined ? undefined : yield* spellings(opts.cwd)
  // On Windows `HOME` may be Git Bash's own spelling (`/c/Users/…`).
  const home = valueOf(opts.startup ?? startupEnv, opts.platform === "win32" ? "USERPROFILE" : "HOME", opts.platform)
  const homes = absolute(home || startupHome, opts.platform) ? yield* spellings(home || startupHome) : []
  const roots = [
    ...(yield* Effect.forEach(opts.roots, spellings)),
    ...(cwd === undefined || homes.some((home) => within(home, cwd, opts.platform)) ? [] : [cwd]),
  ]
  const conf = valueOf(input, "OPENSSL_CONF", opts.platform)
  const trails = new Map(
    yield* Effect.forEach(checked(input, opts), (dir) =>
      fixedDrive(dir, native, opts.platform).pipe(
        Effect.flatMap((fixed) => (fixed ? trail(fs, dir, opts.platform) : Effect.succeed(undefined))),
        Effect.map((found) => [dir, found] as const),
      ),
    ),
  )
  // A directory whose links lead somewhere uncertain is taken for one the agent writes in. A root uncertain in every
  // spelling is passed over on Linux, as every entry that reaches it is uncertain too (`TMPDIR=/dev/shm`). On Windows
  // (a short name {@link spelledOut} could not spell out) nothing can be told inside it or not, so every entry is.
  const known = roots.flat()
  const blind = opts.platform === "win32" && roots.some((found) => found.length === 0)
  const keyOf = yield* keys(
    [...known, ...[...trails.values()].flatMap((found) => (found ? [found.dir, ...found.through] : []))],
    opts.identify ?? identity,
    opts.platform,
  )
  const knownKeys = new Set(known.map(keyOf))
  const judged = {
    ...opts,
    writable: (dir: string) => {
      const found = trails.get(dir)
      return (
        blind ||
        !found ||
        [found.dir, ...found.through].some((each) => within(each, known, opts.platform) || knownKeys.has(keyOf(each)))
      )
    },
  }
  // Its own file too, which the agent could write in the project, whoever set the variable. Linux finds `/dev/null`, a
  // common way to have none, uncertain.
  const unsafe =
    conf !== undefined &&
    conf !== "/dev/null" &&
    (judged.writable(conf) ||
      // Read there, or through a link there, each process finds its own (`/dev/stdin`, on macOS too).
      within(conf, ["/dev"], opts.platform) ||
      trails.get(conf)?.through.some((dir) => within(dir, ["/dev"], opts.platform)) ||
      !(yield* fs.stat(conf).pipe(
        Effect.flatMap((info) =>
          info.type === "File" && info.size <= MAX_CONF_BYTES
            ? fs.readFileString(conf).pipe(Effect.map(inertOpenssl))
            : Effect.succeed(false),
        ),
        // One not there yet may be there by the time the command reads it.
        Effect.catch(() => Effect.succeed(false)),
      )))
  const result = env(
    unsafe ? Object.fromEntries(Object.entries(input).filter(([key]) => key.toUpperCase() !== "OPENSSL_CONF")) : input,
    judged,
  )
  yield* Effect.forEach(listsOf(input, opts.platform), (list) =>
    Effect.forEach(
      judge(list, valueOf(input, list, opts.platform) ?? "", judged).filter((item) => item.kept === undefined),
      (item) => Effect.logDebug("shell tool dropped a search list entry", { list, entry: item.entry }),
    ),
  )
  // Never a variable's value, which may be a secret the student gave a function or a script.
  yield* Effect.forEach(
    Object.keys(input).filter(
      (key) =>
        (!(key in result) || (Object.hasOwn(PRELOADS, key) && result[key] !== input[key])) &&
        !isList(key, opts.platform) &&
        key.toUpperCase() !== "SHLVL",
    ),
    (name) => Effect.logDebug("shell tool dropped a variable or part of it", { name }),
  )
  return result
})

/**
 * A key for each of `dirs` that is the same for every name one directory has. `realpath` spells a directory one way on
 * macOS and Windows, but on Linux it keeps the case it was given, though the project may be on a file system that
 * ignores case (WSL's `/mnt/c`, a vfat or ntfs mount), and it does not see a bind mount. So there a directory is known
 * by {@link identity}; one not there yet, by its nearest directory that is and the rest of its path in lower case, as
 * nothing tells yet whether the case will count.
 */
const keys = Effect.fnUntraced(function* (
  dirs: ReadonlyArray<string>,
  identify: (dir: string) => Promise<string | undefined>,
  platform: NodeJS.Platform,
) {
  if (platform !== "linux") return (dir: string) => dir
  const above = (dir: string): string[] => (dir === "/" ? [dir] : [dir, ...above(path.posix.dirname(dir))])
  const known = new Map(
    yield* Effect.forEach([...new Set(dirs.flatMap(above))], (dir) =>
      Effect.tryPromise(() => identify(dir)).pipe(
        Effect.catch(() => Effect.succeed(undefined)),
        Effect.map((id) => [dir, id] as const),
      ),
    ),
  )
  const keyOf = (dir: string): string =>
    known.get(dir) ??
    (dir === "/" ? "" : `${keyOf(path.posix.dirname(dir))}/${path.posix.basename(dir).normalize("NFC").toLowerCase()}`)
  return keyOf
})

/**
 * The device and inode of `dir`, or undefined when it is not there or its file system gives it no inode. Read as whole
 * numbers: an NTFS file's is larger than a JavaScript number holds exactly, so two directories could look like one.
 */
async function identity(dir: string) {
  const info = await promisify(nodeFs.stat)(dir, { bigint: true })
  return info.ino === 0n ? undefined : `${info.dev}:${info.ino}`
}

/**
 * `file` as `native`, the operating system's `realpath`, spells it. What is not there yet is spelled through the
 * nearest directory above it that is, and `file` is left as it is when there is none.
 */
function spelledOut(
  file: string,
  native: (file: string) => Promise<string>,
  platform: NodeJS.Platform,
): Effect.Effect<string> {
  const paths = platform === "win32" ? path.win32 : path.posix
  const parent = paths.dirname(file)
  return Effect.tryPromise(() => native(file)).pipe(
    Effect.catch(() =>
      parent === file
        ? Effect.succeed(file)
        : spelledOut(parent, native, platform).pipe(Effect.map((dir) => paths.join(dir, paths.basename(file)))),
    ),
  )
}

/**
 * Whether the drive `dir` is on is one the agent cannot map elsewhere: on Windows, one that is there and is itself,
 * not one `subst` or a network mapping made, which can be made again onto the project.
 */
function fixedDrive(dir: string, native: (file: string) => Promise<string>, platform: NodeJS.Platform) {
  if (platform !== "win32") return Effect.succeed(true)
  const root = path.win32.parse(dir).root
  const bare = (file: string) => file.replace(/[\\/]+$/, "").toLowerCase()
  return Effect.tryPromise(() => native(root)).pipe(
    Effect.map((found) => bare(found) === bare(root)),
    Effect.catch(() => Effect.succeed(false)),
  )
}

/** `key` as a variable's name is matched here: in upper case on Windows, which reads it in any. */
function spelledAs(key: string, platform: NodeJS.Platform) {
  return platform === "win32" ? key.toUpperCase() : key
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

/** Whether `name` is a search list, in any case on Windows. */
function isList(name: string, platform: NodeJS.Platform) {
  return LISTS.some((list) => (platform === "win32" ? new RegExp(list.name, "i") : list.name).test(name))
}

/** The search lists `input` holds, by the one name each has ({@link valueOf}); `PATH` always. */
function listsOf(input: NodeJS.ProcessEnv, platform: NodeJS.Platform) {
  const names = Object.keys(input)
    .filter((name) => isList(name, platform))
    .map((name) => spelledAs(name, platform))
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
 * entry is never taken unless the `PATH` Jolli Code started with held it.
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

/**
 * The entries of `name` kept wherever they are, as Jolli Code started with them: those of `PATH` alone, for a virtual
 * environment or a project `bin` the student set up. In any other list one the agent can write in is left out, whoever
 * set it, as a library to preload is.
 */
function startupEntries(name: string, opts: Options) {
  if (name !== "PATH") return new Set<string>()
  return new Set(entries(name, valueOf(opts.startup ?? startupEnv, name, opts.platform) ?? "", opts.platform))
}

/**
 * Each entry of the search list `name`, with what is passed on for it when a program the agent wrote cannot be found
 * there: the directory it names (a `~` read; on Windows still in its quotes).
 */
function judge(name: string, value: string, opts: Options & { readonly writable: (dir: string) => boolean }) {
  const startup = startupEntries(name, opts)
  return entries(name, value, opts.platform).map((entry) => {
    const dir = dirOf(entry, opts)
    if (dir === undefined || (!startup.has(entry) && (uncertain(dir, opts.platform) || opts.writable(dir))))
      return { entry, kept: undefined }
    return { entry, kept: opts.platform === "win32" ? entry : dir }
  })
}

export * as ShellIsolation from "./isolation"
