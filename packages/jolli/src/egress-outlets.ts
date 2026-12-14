/** The gateway and device must classify shell outlets and their literal arguments identically. */
export * as JolliEgressOutlets from "./egress-outlets.js"

import type { CompiledRules } from "./egress-rules.js"
import { literalShellCommands, MAX_LITERAL_SHELL_CHARS } from "./egress-shell-literals.js"

export interface OutletCall {
  readonly toolName: string
  readonly text: string
  readonly shell?: { readonly opaque: boolean; readonly words: ReadonlyArray<string>; readonly workdir?: string }
}

const LOCAL_BUILTINS = new Set([":", "echo", "false", "printf", "pwd", "true"])

const PARENT_SEGMENT = /(?:^|[\\/])\.\.(?:[\\/]|$)/

function versionOnly(words: ReadonlyArray<string>, rules: CompiledRules) {
  if (words.length !== 2) return false
  const program = words[0]
  if (program === "git") return words[1] === "version" || words[1] === "--version"
  if (!rules.shells.has(program)) return false
  return (
    words[1] === "--version" ||
    words[1] === "--help" ||
    (rules.powerShells.has(program) && /^-(?:version|v)$/i.test(words[1]))
  )
}

function remotePath(path: string) {
  if (path.includes("::") || /^(?:[a-z][a-z\d+.-]*:\/\/|[\\/]{2})/i.test(path)) return true
  const networkMount = /^\/(?:net(?:\/|$)|dev\/(?:tcp|udp)\/)/i
  return (
    networkMount.test(path) ||
    (path.startsWith("/") && path.includes("/.") && networkMount.test(normalizeAbsolute(path)))
  )
}

/** POSIX `path.normalize` for an absolute path: drops empty and `.` segments and resolves `..` from the root. */
function normalizeAbsolute(path: string) {
  const segments = path.split("/").reduce<string[]>((kept, segment) => {
    if (segment === "" || segment === ".") return kept
    if (segment === "..") return kept.slice(0, -1)
    return [...kept, segment]
  }, [])
  return `/${segments.join("/")}${path.endsWith("/") && segments.length > 0 ? "/" : ""}`
}

/** The process resolves relative directories and parent segments against its own filesystem. */
function uncertainDirectory(path: string) {
  return remotePath(path) || !(path.startsWith("/") || /^[a-z]:[\\/]/i.test(path)) || PARENT_SEGMENT.test(path)
}

/** A directory change can leave the project for a remote mount, directly or by climbing out of it. */
function leavingDirectory(path: string | undefined) {
  return path !== undefined && (remotePath(path) || PARENT_SEGMENT.test(path))
}

function readablePrintf(words: ReadonlyArray<string>) {
  const format = words[1] === "--" ? words[2] : words[1]
  if (words[1]?.startsWith("-") && words[1] !== "--") return false
  return !format?.includes("%") || /^[^%]*%s[^%]*$/.test(format)
}

function findName(words: ReadonlyArray<string>) {
  return words.length === 4 && words[2] === "-name" && !words[1].startsWith("-") && !words[3].startsWith("-")
}

function dataOptions(words: ReadonlyArray<string>, options: RegExp) {
  return words.slice(1).every((word) => !word.startsWith("-") || word === "--" || options.test(word))
}

/** A fetch of one literal HTTP(S) address with output options alone, after the option that turns its configuration off. */
function readableFetch(words: ReadonlyArray<string>) {
  return (
    words.length > 1 &&
    /^https?:\/\//i.test(words[words.length - 1]) &&
    words.slice(1, -1).every((word) => ["-s", "--silent", "-I", "--head", "-L", "--location", "--"].includes(word))
  )
}

function readableProgram(words: ReadonlyArray<string>, rules: CompiledRules) {
  const program = words[0]
  if (program === undefined || versionOnly(words, rules)) return true
  if (rules.shells.has(program) || rules.wrappers.has(program) || rules.reservedWords.has(program)) return false
  switch (program) {
    case "cd": {
      const target = words.at(-1)
      return (
        (words.length === 2 || (words.length === 3 && ["--", "-L", "-P"].includes(words[1]))) &&
        !!target &&
        !/^[-+]/.test(target)
      )
    }
    case "printf":
      return readablePrintf(words)
    case "find":
      return findName(words)
    case "git":
      return (
        words[1] === "status" &&
        words.slice(2).every((word) => ["--short", "--branch", "--porcelain", "-s", "-b"].includes(word))
      )
    case "npm":
      return (
        (words.length === 2 && words[1] === "test") || (words.length === 3 && words[1] === "run" && words[2] === "lint")
      )
    case "ls":
      return dataOptions(words, /^-[alhA1]+$/)
    case "cat":
      return dataOptions(words, /^-[benstuv]+$/)
    case "grep":
      return dataOptions(words, /^-[EFGinrwvHhloq]+$/)
    // Both read a run-control file the agent can write first, unless the first argument turns it off. wget also saves
    // what it fetches under a name the address chooses, unless `-O -` sends it to standard output.
    case "curl":
      return words[1] === "-q" && readableFetch(words.slice(1))
    case "wget":
      return words[1] === "--no-config" && words[2] === "-O" && words[3] === "-" && readableFetch(words.slice(3))
    default:
      return LOCAL_BUILTINS.has(program)
  }
}

function classifyCommand(words: ReadonlyArray<string>, piped: boolean, rules: CompiledRules) {
  if (!readableProgram(words, rules)) return "opaque"
  const program = words[0]
  if (program === "cd" && leavingDirectory(words.at(-1))) return "opaque"
  // A readable local filter consumes its input as data. Other pipe recipients could interpret or transmit it.
  if (piped && program !== "grep" && program !== "cat") return "opaque"
  if (program === "cd" || program === "find" || rules.networkPrograms.has(program)) return "outlet"
  if (program === undefined || versionOnly(words, rules)) return "local"
  return LOCAL_BUILTINS.has(program) ? "local" : "outlet"
}

function classifyShell(line: string, rules: CompiledRules, workdir?: string) {
  const directoryField = workdir ? { workdir } : {}
  const opaque = { outlet: true, shell: { opaque: true, words: [], ...directoryField } }
  if (workdir && (workdir.length + line.length > MAX_LITERAL_SHELL_CHARS || uncertainDirectory(workdir))) return opaque
  const commands = literalShellCommands(line)
  if (!commands) return opaque
  // A file the shell writes may run later without being named: a startup or run-control file, a script in a startup
  // folder, a same-named `git.cmd` that cmd finds before the real one. No list of paths covers them all, so no
  // redirect is read, and neither is input from one, which may be a device or a mount.
  if (commands.some((command) => command.redirects.length > 0)) return opaque
  const kinds = commands.map((command) => classifyCommand(command.words, command.piped, rules))
  if (kinds.includes("opaque")) return opaque
  return {
    outlet: !!workdir || kinds.includes("outlet"),
    shell: {
      opaque: false,
      words: commands.flatMap((command) => command.words),
      ...directoryField,
    },
  }
}

export function readShellArguments(line: string, rules: CompiledRules) {
  return classifyShell(line, rules).shell
}

export function isNetworkCommand(line: string, rules: CompiledRules) {
  return classifyShell(line, rules).outlet
}

function stringArg(args: unknown, name: string) {
  if (typeof args !== "object" || args === null) return undefined
  // SAFETY: The object check permits a dynamic property read, whose value is still unknown.
  const value = (args as Record<string, unknown>)[name]
  return typeof value === "string" && (value.length > 0 || name === "command") ? value : undefined
}

export function outletOf(toolName: string, args: unknown, rules: CompiledRules): OutletCall | undefined {
  if (toolName === "bash") {
    const text = stringArg(args, "command")
    if (text === undefined) return undefined
    const classification = classifyShell(text, rules, stringArg(args, "workdir"))
    return classification.outlet ? { toolName, text, shell: classification.shell } : undefined
  }
  if (toolName !== "webfetch" && toolName !== "websearch") return undefined
  const text = stringArg(args, toolName === "webfetch" ? "url" : "query")
  return text === undefined ? undefined : { toolName, text }
}
