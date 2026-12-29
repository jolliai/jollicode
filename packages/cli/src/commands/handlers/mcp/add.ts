import { OpenCode } from "@opencode/client/promise"
import { Service } from "@opencode/client/effect/service"
import { ServerConnection } from "../../../services/server-connection"
import { ManagedLauncher } from "../../../services/managed-launcher"
import { Brand } from "@opencode/util/brand"
import { EOL } from "node:os"
import path from "node:path"
import { readFile, stat, writeFile } from "node:fs/promises"
import { Effect, Option } from "effect"
import { applyEdits, modify } from "jsonc-parser"
import { Global } from "@opencode/util/global"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"

export default Runtime.handler(
  Commands.commands.mcp.commands.add,
  Effect.fn("cli.mcp.add")(function* (input) {
    const url = Option.getOrUndefined(input.url)
    const headers = Option.getOrUndefined(input.header)
    const environment = Option.getOrUndefined(input.env)
    // The CLI framework strands `--` operands on the root command, so read the local server command
    // straight from argv after `--`. This also lets the command carry its own flags (e.g. `npx -y`).
    const dash = process.argv.indexOf("--")
    const command = dash === -1 ? [...input.command] : process.argv.slice(dash + 1)

    const hasCommand = command.length > 0
    if (url && hasCommand)
      return yield* Effect.fail(new Error("Provide either --url <url> or a command after --, not both"))
    if (!url && !hasCommand) return yield* Effect.fail(new Error("Provide either --url <url> or a command after --"))
    if (url && !URL.canParse(url)) return yield* Effect.fail(new Error(`Invalid URL: ${url}`))
    if (url && environment) return yield* Effect.fail(new Error("--env is only valid for local MCP servers"))
    if (hasCommand && headers) return yield* Effect.fail(new Error("--header is only valid for remote MCP servers"))

    const server = url
      ? { type: "remote" as const, url, ...(headers ? { headers } : {}) }
      : { type: "local" as const, command, ...(environment ? { environment } : {}) }

    const global = yield* Global.Service
    const configPath = yield* Effect.promise(() =>
      resolveConfigPath(input.global ? global.config : process.cwd(), input.global),
    )
    const edit = yield* Effect.tryPromise(() => prepare(configPath, input.name, server))
    const renewal =
      input.global || ManagedLauncher.requested()
        ? undefined
        : yield* preserve(edit).pipe(Effect.catch(() => Effect.undefined))
    yield* Effect.tryPromise(() => writeFile(configPath, edit.to))
    const approved =
      input.global ||
      ManagedLauncher.requested() ||
      (renewal &&
        (yield* renewal.pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        )))
    process.stdout.write(`MCP server "${input.name}" added to ${configPath}` + EOL)
    if (!approved)
      process.stdout.write("It starts once you approve the project. Run jollicode trust to review it." + EOL)
  }),
)

export async function resolveConfigPath(directory: string, global = false) {
  const json = `${Brand.bin}.json`
  const jsonc = `${Brand.bin}.jsonc`
  const names = global
    ? Global.globalConfigNames.toReversed()
    : [json, jsonc, path.join(`.${Brand.bin}`, json), path.join(`.${Brand.bin}`, jsonc)]
  const candidates = names.map((name) => path.join(directory, name))
  for (const candidate of candidates) {
    if (
      await stat(candidate).then(
        (info) => info.isFile(),
        () => false,
      )
    )
      return candidate
  }
  return candidates[0]
}

async function prepare(configPath: string, name: string, server: unknown) {
  const text = await readFile(configPath, "utf8").catch((error) => {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return undefined
    throw error
  })
  const edits = modify(text ?? "{}", ["mcp", "servers", name], server, {
    formattingOptions: { tabSize: 2, insertSpaces: true },
  })
  return { path: configPath, from: text, to: applyEdits(text ?? "{}", edits) }
}

const preserve = Effect.fn("cli.mcp.preserveProjectTrust")(function* (edit: Awaited<ReturnType<typeof prepare>>) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return
  const { endpoint, interactiveTrust } = yield* ServerConnection.resolve({ autostart: false, interactive: true })
  if (!interactiveTrust) return
  const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
  const location = { directory: process.cwd() }
  const api = client.experimental.projectTrust
  const report = (yield* Effect.tryPromise(() => api.get({ location }))).data
  if (!report.available || report.active === "restricted" || !report.fingerprint) return
  const { expectedFingerprint } = yield* Effect.promise(() => import("@opencode/server/project-trust-edit"))
  const project = yield* Effect.tryPromise(() => client.location.get({ location }))
  const fingerprint = yield* expectedFingerprint(project, report.fingerprint, edit)
  if (!fingerprint) return
  return Effect.tryPromise(() => interactiveTrust({ location, fingerprint, decision: "trusted" }))
})
