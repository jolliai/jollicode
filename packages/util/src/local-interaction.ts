export * as LocalInteraction from "./local-interaction.js"

import { createHmac } from "node:crypto"
import { request } from "node:http"
import { Redacted } from "effect"
import { WindowsInteraction } from "./windows-interaction.js"

export type WindowsChannel = { readonly port: number; readonly sealedKey: string }
export type Endpoint = {
  readonly interactionSocket?: string
  readonly interactionWindows?: WindowsChannel
}

export const header = "x-opencode-interactive-proof"

export function sign(key: Redacted.Redacted, target: string, body: string | Uint8Array) {
  return createHmac("sha256", Redacted.value(key)).update(target).update("\n", "utf8").update(body).digest("hex")
}

export function available(endpoint: Endpoint) {
  return !!(endpoint.interactionSocket || endpoint.interactionWindows)
}

export function allows(path: string) {
  if (path === "/api/experimental/project-trust") return true
  return /^\/api\/(?:rpc\/jolli\.course-task\/(?:list|tasks|start|get|turnIn)|session\/[^/]+\/(?:prompt|command|(?:permission|form)\/[^/]+\/reply))$/.test(
    path,
  )
}

/**
 * The channel could not be reached, so the request never left this process. Only then may a caller send the same
 * request over the ordinary API: nothing can have been admitted twice.
 */
export class UnreachableError extends Error {}

export async function send(input: {
  endpoint: Endpoint
  target: string
  body: string
  authorization: string
  signal?: AbortSignal
}) {
  input.signal?.throwIfAborted()
  const url = new URL(input.target, "http://localhost")
  if (!input.target.startsWith("/") || url.origin !== "http://localhost" || !allows(url.pathname))
    throw new Error("Unexpected local interaction target")

  const target = url.pathname + url.search
  const socket = input.endpoint.interactionSocket
  const { proof, ...address } = socket
    ? { socketPath: socket, proof: "local" }
    : await windowsConnection(input.endpoint.interactionWindows, target, input.body).catch((error: unknown) => {
        throw new UnreachableError(error instanceof Error ? error.message : "Local interactive service unavailable")
      })

  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    let connected = false
    const outgoing = request(
      {
        ...address,
        path: target,
        method: "POST",
        agent: false,
        headers: {
          authorization: input.authorization,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(input.body),
          [header]: proof,
        },
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      },
      (response) => {
        response.setEncoding("utf8")
        let body = ""
        response.on("data", (chunk: string) => {
          body += chunk
        })
        response.on("end", () => resolve({ status: response.statusCode ?? 500, body }))
        response.on("error", reject)
      },
    )
    outgoing.on("socket", (connection) => {
      if (!connection.connecting) return void (connected = true)
      connection.once("connect", () => (connected = true))
    })
    outgoing.on("error", (error) =>
      reject(connected || input.signal?.aborted ? error : new UnreachableError(error.message)),
    )
    outgoing.end(input.body)
  })
}

async function windowsConnection(channel: WindowsChannel | undefined, target: string, body: string) {
  if (!channel || !Number.isInteger(channel.port) || channel.port < 1 || channel.port > 65535)
    throw new Error("Local interactive service unavailable")
  return {
    hostname: "127.0.0.1",
    port: channel.port,
    proof: sign(await WindowsInteraction.open(channel.sealedKey), target, body),
  }
}

/**
 * Sends over the channel, or over the ordinary API at `origin` when the channel cannot be reached. A course Session
 * still refuses the unsigned request, so this only keeps ordinary Sessions working when the channel is gone, such as
 * after a temporary-directory cleaner removed the socket of a long-running service.
 */
export function sendOrFallback(
  input: Parameters<typeof send>[0] & { origin: string; beforeFallback?: () => Promise<void> },
) {
  return send(input).catch(async (error: unknown) => {
    if (!(error instanceof UnreachableError)) throw error
    if (new URL(input.target, input.origin).pathname === "/api/experimental/project-trust")
      return {
        status: 503,
        body: JSON.stringify({
          _tag: "ServiceUnavailableError",
          message:
            "Local interaction channel unavailable. Restart the app, or run jollicode service restart, and try again.",
        }),
      }
    if (input.beforeFallback) await input.beforeFallback()
    const response = await fetch(new URL(input.target, input.origin), {
      method: "POST",
      headers: { authorization: input.authorization, "content-type": "application/json" },
      body: input.body,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    })
    return { status: response.status, body: await response.text() }
  })
}

export function response(data: { status: number; body: string }) {
  return new Response(data.body || null, { status: data.status, headers: { "content-type": "application/json" } })
}
