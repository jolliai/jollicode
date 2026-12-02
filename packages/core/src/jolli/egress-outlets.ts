/** The gateway and device must classify shell outlets and their literal arguments identically. */
export * as JolliEgressOutlets from "./egress-outlets"

import { posix } from "node:path"
import type { CompiledRules } from "./egress-rules"
import { literalShellCommands, MAX_LITERAL_SHELL_CHARS } from "./egress-shell-literals"

export interface OutletCall {
  readonly toolName: string
  readonly text: string
  readonly shell?: { readonly opaque: boolean; readonly words: ReadonlyArray<string>; readonly workdir?: string }
}

const LOCAL_BUILTINS = new Set([":", "echo", "false", "printf", "pwd", "true"])

const STARTUP_FILES = new Set([
  ".bash_aliases",
  ".bash_login",
  ".bash_logout",
  ".bash_profile",
  ".bashrc",
  ".curlrc",
  ".envrc",
  ".npmrc",
  ".profile",
  ".wgetrc",
  ".zlogin",
  ".zlogout",
  ".zprofile",
  ".zshenv",
  ".zshrc",
  "_curlrc",
  "bashrc",
  "config.fish",
  "curlrc",
  "microsoft.powershell_profile.ps1",
  "npmrc",
  "profile",
  "profile.ps1",
  "wgetrc",
  "zlogin",
  "zlogout",
  "zprofile",
  "zshenv",
  "zshrc",
])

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
    networkMount.test(path) || (path.startsWith("/") && path.includes("/.") && networkMount.test(posix.normalize(path)))
  )
}

/** The process resolves relative directories and parent segments against its own filesystem. */
function uncertainDirectory(path: string) {
  return (
    remotePath(path) ||
    !(posix.isAbsolute(path) || /^[a-z]:[\\/]/i.test(path)) ||
    /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(path)
  )
}

function startupPath(path: string) {
  const target = posix.normalize(path)
  const name = posix.basename(target).toLowerCase()
  if (STARTUP_FILES.has(name)) return true
  return name.endsWith(".fish") && /(?:^|\/)(?:vendor_)?conf\.d$/i.test(posix.dirname(target))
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
    case "curl":
    case "wget":
      return (
        words.length > 1 &&
        /^https?:\/\//i.test(words[words.length - 1]) &&
        words.slice(1, -1).every((word) => ["-s", "--silent", "-I", "--head", "-L", "--location", "--"].includes(word))
      )
    default:
      return LOCAL_BUILTINS.has(program)
  }
}

/** Redirected output is readable only when every output value is already a literal argument. */
function literalOutput(words: ReadonlyArray<string>) {
  if (words[0] === "echo") return true
  if (words[0] !== "printf") return false
  const index = words[1] === "--" ? 2 : 1
  const format = words[index]
  return !format?.includes("%") || (format === "%s" && words.length === index + 2)
}

function redirectTarget(path: string, directory: string) {
  if (posix.isAbsolute(path) || path.startsWith("~") || remotePath(path)) return path
  return posix.join(directory, path)
}

function classifyCommand(
  words: ReadonlyArray<string>,
  redirects: ReadonlyArray<string>,
  piped: boolean,
  directory: string | undefined,
  rules: CompiledRules,
) {
  const targets = directory ? redirects.map((path) => redirectTarget(path, directory)) : redirects
  if (!readableProgram(words, rules) || targets.some(startupPath)) return "opaque"
  const program = words[0]
  // A readable local filter consumes its input as data. Other pipe recipients could interpret or transmit it.
  if (piped && program !== "grep" && program !== "cat") return "opaque"
  // A redirect can resolve to a mount or symlink even when its literal path looks local.
  if (redirects.length > 0) return literalOutput(words) ? "outlet" : "opaque"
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
  // A redirect may change what a later segment executes or where its input comes from.
  if (commands.length > 1 && commands.some((command) => command.redirects.length > 0)) return opaque
  // Resolving multiple targets against a long working directory shares the command's literal-reading limit.
  const redirects = commands[0]?.redirects.length ?? 0
  if (workdir && redirects * workdir.length + line.length > MAX_LITERAL_SHELL_CHARS) return opaque
  const directory = redirects > 0 ? workdir?.replaceAll("\\", "/") : undefined
  const kinds = commands.map((command) =>
    classifyCommand(command.words, command.redirects, command.piped, directory, rules),
  )
  if (kinds.includes("opaque")) return opaque
  return {
    outlet: !!workdir || kinds.includes("outlet"),
    shell: {
      opaque: false,
      words: commands.flatMap((command) => command.words.concat(command.redirects)),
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
  const value: unknown = Reflect.get(args, name)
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
