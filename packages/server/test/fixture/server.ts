import { OpenCode } from "@opencode/client"
import { Effect, Redacted } from "effect"
import { InteractivePrompt } from "../../src/interactive-prompt"
import { HttpServer } from "effect/http"
import { ServerProcess } from "../../src/process"

const key = Redacted.make("fixture")

export const startServer = Effect.fnUntraced(function* (directory: string) {
  const server = yield* ServerProcess.start<never, never>({
    hostname: "127.0.0.1",
    port: 0,
    password: "secret",
    interactivePrompt: key,
    app: { version: "test-version" },
    database: { path: ":memory:" },
    config: { directory },
    fs: { filewatcher: false },
    models: { fetch: false },
  })
  return {
    base: HttpServer.formatAddress(server.address),
    headers: { authorization: `Basic ${btoa("jolli:secret")}` },
  }
})

export const approveProject = Effect.fnUntraced(function* (
  server: { base: string; headers: Record<string, string> },
  directory: string,
) {
  const trust = OpenCode.make({
    baseUrl: server.base,
    headers: server.headers,
    fetch: Object.assign(
      (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input))
        const headers = new Headers(init?.headers)
        if (typeof init?.body === "string")
          headers.set(InteractivePrompt.header, InteractivePrompt.sign(key, url.pathname + url.search, init.body))
        return fetch(input, { ...init, headers })
      },
      { preconnect: fetch.preconnect },
    ),
  }).experimental.projectTrust
  const location = { directory }
  const report = yield* Effect.promise(() => trust.get({ location }))
  if (!report.data.fingerprint) throw new Error("Missing fixture fingerprint")
  const fingerprint = report.data.fingerprint
  yield* Effect.promise(() => trust.decide({ location, fingerprint, decision: "trusted" }))
})
