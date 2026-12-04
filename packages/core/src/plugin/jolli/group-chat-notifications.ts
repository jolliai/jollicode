import { Schema } from "effect"
import { Jolli } from "@opencode/schema/jolli"
import { groupChatID, sameOrg, type OrgScope } from "@opencode/jolli/org-scoped-id"
import { scopedRequest, JolliApiError, type GatewayRequest } from "./api.js"
import {
  JolliGroupChat,
  MercureConfig,
  MercureToken,
  STREAM_IDLE_MS,
  groupJson,
  readFrames,
  type Frame,
} from "./group-chat.js"
import { SignedOutError } from "./auth.js"

/** An account-wide stream's envelope, rather than its transport or topic, identifies the organization. */
export function notificationChat(frame: Frame, allowed: ReadonlySet<string>) {
  const org = frame.org
  if (!org || !allowed.has(`${org.tenantSlug}:${org.orgSlug}`)) return
  const chat = (publicId: string) =>
    Schema.is(Jolli.GroupChatID)(`${org.tenantSlug}:${org.orgSlug}:${publicId}`)
      ? groupChatID(org, publicId)
      : undefined
  if (frame.type === "chats:changed" && typeof frame.convoId === "string") {
    const id = chat(frame.convoId)
    return id ? { type: "listChanged" as const, id } : undefined
  }
  const notice = Schema.decodeUnknownOption(
    Schema.Struct({ type: Schema.Literal("group-chat-mention"), payload: Schema.Struct({ recordId: Schema.String }) }),
  )(frame.notification)
  if (frame.type !== "notification:created" || notice._tag === "None") return
  const id = chat(notice.value.payload.recordId)
  return id ? { type: "mention" as const, id } : undefined
}

export const backoff = (failures: number) => Math.min(1000 * 2 ** Math.max(failures - 1, 0), 30_000)

/** Only an unavailable hub falls back to the direct endpoint; an authorization refusal keeps its meaning. */
export async function openHub(
  chat: JolliGroupChat.Interface,
  request: GatewayRequest,
  subject: object,
  signal: AbortSignal,
  send: typeof fetch,
  later: (ms: number, callback: () => void) => AbortController,
) {
  const config = await chat
    .fetchGroupResource(request, "/api/mercure/config", "GET", undefined, signal)
    .then(async (response) => Schema.decodeUnknownSync(MercureConfig)(await groupJson(response, "/api/mercure/config")))
    .catch((error: unknown) => {
      if (error instanceof JolliApiError && error.status === 401) throw error
      return undefined
    })
  if (!config?.enabled || !config.hubUrl) return
  const token = await chat
    .fetchGroupResource(request, "/api/mercure/token", "POST", subject, signal)
    .then(async (response) => Schema.decodeUnknownSync(MercureToken)(await groupJson(response, "/api/mercure/token")))
    .catch((error: unknown) => {
      if (error instanceof JolliApiError && [401, 403, 404].includes(error.status ?? 0)) throw error
      return undefined
    })
  const url = URL.parse(config.hubUrl)
  if (!token?.topics.length || !url) return
  if (
    url.protocol !== "https:" &&
    !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
  )
    return
  token.topics.forEach((topic) => url.searchParams.append("topic", topic))
  const deadline = new AbortController()
  const timer = later(15_000, () => deadline.abort())
  const response = await send(url, {
    signal: AbortSignal.any([signal, deadline.signal]),
    redirect: "error",
    headers: { Authorization: `Bearer ${token.token}`, Accept: "text/event-stream" },
  })
    .catch(() => undefined)
    // Only response headers have a deadline; the normal stream keeps its idle timeout.
    .finally(() => timer.abort())
  if (response?.ok) return { response, token }
  await response?.body?.cancel()
}

export function notifications(input: {
  readonly chat: JolliGroupChat.Interface
  readonly send: typeof fetch
  readonly request: () => Promise<GatewayRequest>
  readonly current: () => Promise<boolean>
  readonly refresh: (token: string) => Promise<unknown>
  readonly event: (type: "mention" | "listChanged", chatID?: Jolli.GroupChatID) => void
  readonly pause: (ms: number, signal: AbortSignal) => Promise<void>
  readonly later: (ms: number, callback: () => void) => AbortController
  readonly signal: AbortSignal
}) {
  const abort = new AbortController()
  const signal = AbortSignal.any([abort.signal, input.signal])
  let nudge: AbortController | undefined
  const reopened = () => {
    nudge?.abort()
    nudge = input.later(250, () => input.event("listChanged"))
  }
  const consume = async (response: Response, allowed: ReadonlySet<string>) => {
    for await (const frame of readFrames(response, STREAM_IDLE_MS, input.later)) {
      if (signal.aborted) return
      if (!(await input.current()) || signal.aborted) return
      if (frame.type === "session_revoked") return reopened()
      const event = notificationChat(frame, allowed)
      if (event) input.event(event.type, event.id)
    }
  }
  const finished = async (error: unknown, token: string | undefined) => {
    if (signal.aborted) return true
    if (!(error instanceof JolliApiError) || error.status !== 401 || token === undefined) return false
    const refusal = await input.refresh(token).then(
      () => undefined,
      (cause: unknown) => cause,
    )
    if (refusal instanceof SignedOutError) {
      abort.abort()
      return true
    }
    await input.current()
    return signal.aborted
  }
  const follow = async (org: OrgScope, home: OrgScope, allowed: ReadonlySet<string>, attempt: AbortSignal) => {
    let failures = 0
    while (!attempt.aborted) {
      let opened = false
      let token: string | undefined
      const error = await (async () => {
        const request = await input.request()
        token = request.token
        const response = await input.chat.fetchGroupResource(
          scopedRequest(request, sameOrg(org, home) ? undefined : org),
          "/api/notifications/stream",
          "GET",
          undefined,
          attempt,
        )
        opened = true
        reopened()
        await consume(response, allowed)
      })().then(
        () => undefined,
        (cause: unknown) => cause,
      )
      if (attempt.aborted || (error !== undefined && (await finished(error, token)))) return
      failures = opened ? 0 : failures + 1
      await input.pause(opened ? 1000 : backoff(failures), attempt)
    }
  }
  const run = (async () => {
    let failures = 0
    while (!signal.aborted) {
      const attempt = new AbortController()
      const active = AbortSignal.any([signal, attempt.signal])
      const expiry = input.later(4 * 60_000, () => attempt.abort())
      let retry: AbortController | undefined
      let opened = false
      let token: string | undefined
      const error = await (async () => {
        const request = await input.request()
        token = request.token
        const environment = await input.chat.groupEnvironment(request, active)
        const orgs = new Map(
          environment.courses.map((course) => [`${course.org.tenantSlug}:${course.org.orgSlug}`, course.org]),
        )
        const allowed = new Set(orgs.keys())
        const hub = orgs.size
          ? await openHub(
              input.chat,
              request,
              { type: "notifications", allOrgs: true },
              active,
              input.send,
              input.later,
            ).catch((cause: unknown) => {
              if (cause instanceof JolliApiError && cause.status === 401) throw cause
              return undefined
            })
          : undefined
        opened = true
        if (!orgs.size) return input.pause(4 * 60_000, active)
        if (hub) {
          if (hub.token.incomplete) retry = input.later(30_000, () => attempt.abort())
          reopened()
          return consume(hub.response, allowed)
        }
        await Promise.all(Array.from(orgs.values(), (org) => follow(org, environment.home, allowed, active)))
      })().then(
        () => undefined,
        (cause: unknown) => cause,
      )
      expiry.abort()
      retry?.abort()
      attempt.abort()
      if (signal.aborted || (error !== undefined && !opened && (await finished(error, token)))) return
      failures = opened ? 0 : failures + 1
      await input.pause(opened ? 1000 : backoff(failures), signal)
    }
  })().finally(() => nudge?.abort())
  return {
    run,
    stop: () => {
      abort.abort()
      nudge?.abort()
    },
  }
}
