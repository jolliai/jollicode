export * as JolliGroupChatFeed from "./group-chat-feed.js"

import { Clock, Context, Effect, Exit, Layer, PubSub, Schema, Scope, Stream } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { httpClient, httpFetch } from "@opencode/util/effect/app-node-platform"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { Event } from "@opencode/schema/event"
import { Jolli } from "@opencode/schema/jolli"
import { JolliGroupChatEvent } from "@opencode/schema/jolli-group-chat-event"
import { parseGroupChatID } from "@opencode/jolli/org-scoped-id"
import { Bus } from "../../bus.js"
import { JolliAuth, SignedOutError } from "./auth.js"
import { JolliHost } from "./host.js"
import { JolliGroupChatCache, type GroupChatCache } from "./group-chat-cache.js"
import {
  JolliGroupChat,
  accessRevoked,
  frameOf,
  TurnBaseline,
  groupJson,
  readFrames,
  type Frame,
} from "./group-chat.js"
import { JolliGroupChatResources } from "./group-chat-resources.js"
import { JolliReference } from "./reference.js"
import { JolliApiError, type GatewayRequest } from "./api.js"
import type { AccountIdentity, ManagedGatewayAuth } from "./gateway-auth.js"
import { JolliCredentialLifecycle } from "./credential-lifecycle.js"
import { backoff, notifications, openHub } from "./group-chat-notifications.js"

export type FeedEvent = (typeof JolliGroupChatEvent.Event.Definitions)[number]["Type"]
type Notification = FeedEvent extends infer T ? (T extends FeedEvent ? Pick<T, "type" | "data"> : never) : never

export const RelayCapacity = 4_096
export const RelayChatCapacity = 256
export const RelayBatchSize = 64

type Dispatch = { readonly event: FeedEvent; readonly clients: ReadonlySet<string> }
type Relayed = {
  readonly identity: string
  readonly event: Notification
  readonly clients: ReadonlySet<string>
}
type Recovery = { again: boolean; timer?: AbortController }

type Watch = {
  readonly identity: string
  readonly credential: AccountIdentity
  readonly account: string
  readonly id: Jolli.GroupChatID
  readonly clients: Set<string>
  readonly abort: AbortController
  relay?: AbortController
  sending: boolean
  ownTurn?: unknown
  rejoin?: (release: () => void) => Promise<void>
  revoked?: boolean
  timer?: AbortController
}

type Adapter = {
  readonly identity: AccountIdentity
  readonly abort: AbortController
  readonly send: typeof fetch
  readonly chat: JolliGroupChat.Interface
  readonly resources: Promise<JolliGroupChatResources.Interface>
  readonly reference: ReturnType<typeof JolliReference.make>
}
type FeedRequest = GatewayRequest & {
  readonly key: string
  readonly credential: AccountIdentity
  readonly adapter: Adapter
}

/** One account-wide owner, independent of Location and of the public event transport. */
export const make = Effect.fn("JolliGroupChatFeed.make")(function* (options: {
  readonly auth: ManagedGatewayAuth
  readonly bus: Bus.Interface
  readonly cache?: GroupChatCache
  readonly send?: typeof fetch
  readonly readCatalog?: (
    request: GatewayRequest,
    expectedIdentity: AccountIdentity,
  ) => ReturnType<Parameters<typeof JolliGroupChat.make>[0]["readCatalog"]>
}) {
  const context = yield* Effect.context<HttpClient.HttpClient>()
  const clock = yield* Clock.Clock
  const run = Effect.runPromiseWith(context)
  const root = new AbortController()
  const events = yield* PubSub.unbounded<Dispatch>()
  const watches = new Map<string, Watch>()
  const clients = new Map<string, Set<string>>()
  const readers = new Set<Jolli.GroupChatID>()
  const tasks = new Set<Promise<void>>()
  const pending: Relayed[] = []
  const refreshing = new Set<string>()
  let known = yield* options.auth.current().pipe(Effect.orElseSucceed(() => undefined))
  let adapter: Adapter | undefined
  let stopNotifications: (() => void) | undefined
  let relaying: Promise<void> | undefined
  let recovery: Recovery | undefined
  let credentialUpdates: Promise<void> = Promise.resolve()

  const attempt = <A>(operation: () => Promise<A>) => Effect.tryPromise({ try: operation, catch: (cause) => cause })
  const now = () => run(Clock.currentTimeMillis)
  const warn = (message: string, error: unknown) => {
    void run(Effect.logWarning(message, { error }))
  }
  const spawn = (task: Promise<void>) => {
    const tracked = task
      .catch((error: unknown) => warn("Group chat background task failed", error))
      .finally(() => tasks.delete(tracked))
    tasks.add(tracked)
  }
  const pause = (ms: number, signal: AbortSignal) => {
    if (signal.aborted || ms <= 0) return Promise.resolve()
    return run(
      Effect.raceFirst(
        Effect.sleep(ms),
        Effect.callback<void>((resume) => {
          const done = () => resume(Effect.void)
          signal.addEventListener("abort", done, { once: true })
          if (signal.aborted) done()
          return Effect.sync(() => signal.removeEventListener("abort", done))
        }),
      ),
    )
  }
  const later = (ms: number, callback: () => void) => {
    const abort = new AbortController()
    const signal = AbortSignal.any([root.signal, abort.signal])
    spawn(
      pause(ms, signal).then(() => {
        if (!signal.aborted) callback()
      }),
    )
    return abort
  }
  function recipients(event: Notification) {
    if (
      event.type === JolliGroupChatEvent.Event.Answer.type ||
      event.type === JolliGroupChatEvent.Event.Changed.type ||
      event.type === JolliGroupChatEvent.Event.Revoked.type
    ) {
      const chatID = event.data.chatID
      if (chatID) return new Set(watches.get(JSON.stringify([JolliCredentialLifecycle.key(known), chatID]))?.clients)
    }
    return new Set(clients.keys())
  }
  async function emit(event: Notification, identity?: string, targets: ReadonlySet<string> = recipients(event)) {
    const created = await now()
    if (identity !== undefined && (root.signal.aborted || identity !== JolliCredentialLifecycle.key(known))) return
    await run(PubSub.publish(events, { event: { id: Event.ID.create(), created, ...event }, clients: targets }))
  }
  function stopStreams() {
    Array.from(watches.values()).forEach(dispose)
    stopNotifications?.()
    stopNotifications = undefined
  }
  async function credentialChanged(current: AccountIdentity | undefined, sameAccount: boolean) {
    if (JolliCredentialLifecycle.key(current) === JolliCredentialLifecycle.key(known)) return
    known = current
    recovery?.timer?.abort()
    recovery = undefined
    pending.length = 0
    refreshing.clear()
    adapter?.abort.abort()
    adapter?.chat.reset()
    adapter = undefined
    stopStreams()
    if (!sameAccount) readers.clear()
    options.cache?.forget(current?.cacheIdentity)
    await emit({ type: JolliGroupChatEvent.Event.Reset.type, data: sameAccount ? { sameAccount: true } : {} })
  }
  function reconcileCredentials() {
    // A request result and a credential event may arrive in either order. Only a fresh, ordered read owns reset.
    const next = credentialUpdates.then(async () => {
      const current = await run(options.auth.current())
      await credentialChanged(current, JolliCredentialLifecycle.sameAccount(known, current))
      return current
    })
    credentialUpdates = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }
  async function following(identity: string) {
    if (identity !== JolliCredentialLifecycle.key(known) || root.signal.aborted) return false
    const current = await reconcileCredentials()
    return (
      !root.signal.aborted &&
      JolliCredentialLifecycle.key(current) === identity &&
      JolliCredentialLifecycle.key(known) === identity
    )
  }
  async function assertCurrent(identity: AccountIdentity) {
    if (!(await following(JolliCredentialLifecycle.key(identity) ?? ""))) throw accountChanged()
    await run(options.auth.assertCurrent(identity)).catch(async (error: unknown) => {
      if (!(error instanceof SignedOutError)) throw error
      await reconcileCredentials()
      throw accountChanged()
    })
    if (JolliCredentialLifecycle.key(known) !== JolliCredentialLifecycle.key(identity)) throw accountChanged()
  }
  function makeAdapter(identity: AccountIdentity): Adapter {
    const abort = new AbortController()
    const outbound = options.send ?? fetch
    const send: typeof fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        await assertCurrent(identity)
        const signal = AbortSignal.any([
          root.signal,
          abort.signal,
          ...(init?.signal ? [init.signal] : []),
          ...(input instanceof Request ? [input.signal] : []),
        ])
        const response = await outbound(input, { ...init, signal })
        await assertCurrent(identity).catch(async (error: unknown) => {
          await response.body?.cancel().catch(() => undefined)
          throw error
        })
        // A response body can outlive its headers, including signed downloads and long voice responses.
        const body =
          response.body?.pipeThrough(
            new TransformStream<Uint8Array, Uint8Array>({
              async transform(chunk, controller) {
                await assertCurrent(identity)
                controller.enqueue(chunk)
              },
            }),
          ) ?? null
        return new Response(body, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        })
      },
      { preconnect: outbound.preconnect },
    )
    const chat = JolliGroupChat.make({
      send,
      readCatalog: async (request) => {
        await assertCurrent(identity)
        const result = await options.readCatalog?.(request, identity)
        await assertCurrent(identity)
        return result
      },
    })
    return {
      identity,
      abort,
      send,
      chat,
      resources: run(JolliGroupChatResources.make({ chat, send })),
      reference: JolliReference.make({ chat }),
    }
  }
  async function currentGroupChatRequest(): Promise<FeedRequest> {
    const snapshot = await run(options.auth.request()).catch(async (error: unknown) => {
      if (!(error instanceof SignedOutError)) throw error
      if (await reconcileCredentials()) throw accountChanged()
      throw new JolliApiError({ path: "group-chat", status: 401, message: "Sign in to Jolli" })
    })
    const current = await reconcileCredentials()
    if (!snapshot) {
      if (current) throw accountChanged()
      throw new JolliApiError({ path: "group-chat", status: 401, message: "Sign in to Jolli" })
    }
    const key = JolliCredentialLifecycle.key(snapshot.identity)
    if (!key || key !== JolliCredentialLifecycle.key(current) || key !== JolliCredentialLifecycle.key(known))
      throw accountChanged()
    adapter ??= makeAdapter(snapshot.identity)
    return { ...snapshot.request, key, credential: snapshot.identity, adapter }
  }
  function accountChanged() {
    return new JolliApiError({
      path: "group-chat",
      status: 409,
      code: "account_changed",
      message: "The active Jolli account changed",
    })
  }
  const signedOut = (error: unknown) =>
    error instanceof SignedOutError ||
    (error instanceof JolliApiError && error.status === 401 && error.path === "group-chat")
  function relay(identity: string, event: Notification, targets = recipients(event)) {
    if (root.signal.aborted || identity !== JolliCredentialLifecycle.key(known)) return
    const chatID = "chatID" in event.data ? event.data.chatID : undefined
    const key = JSON.stringify([identity, chatID])
    if (event.type === JolliGroupChatEvent.Event.Answer.type && refreshing.has(key)) return
    const refresh =
      event.type === JolliGroupChatEvent.Event.Changed.type ||
      event.type === JolliGroupChatEvent.Event.Mention.type ||
      event.type === JolliGroupChatEvent.Event.ListChanged.type
    if (
      refresh &&
      pending.some(
        (item) =>
          item.identity === identity &&
          item.event.type === event.type &&
          ("chatID" in item.event.data ? item.event.data.chatID : undefined) === chatID,
      )
    )
      return
    const overflow = pending.length >= RelayCapacity
    const crowded =
      chatID &&
      pending.filter(
        (item) => item.identity === identity && "chatID" in item.event.data && item.event.data.chatID === chatID,
      ).length >= RelayChatCapacity
    if (overflow) {
      // A global overflow can involve more chats than fit individually: one reset asks every consumer to reread.
      pending.length = 0
      refreshing.clear()
      pending.push({
        identity,
        event: { type: JolliGroupChatEvent.Event.Reset.type, data: { sameAccount: true } },
        clients: new Set(clients.keys()),
      })
    }
    if (!overflow && crowded && chatID) {
      const revoking = event.type === JolliGroupChatEvent.Event.Revoked.type
      const revoked = pending.filter(
        (item) =>
          item.identity === identity &&
          item.event.type === JolliGroupChatEvent.Event.Revoked.type &&
          item.event.data.chatID === chatID,
      )
      pending.splice(
        0,
        pending.length,
        ...pending.filter(
          (item) => item.identity !== identity || !("chatID" in item.event.data) || item.event.data.chatID !== chatID,
        ),
      )
      if (revoked.length || revoking) {
        // A reread cannot replace revocation, and a later watcher must not inherit its earlier recipients.
        pending.push({
          identity,
          event: { type: JolliGroupChatEvent.Event.Revoked.type, data: { chatID } },
          clients: new Set([...revoked.flatMap((item) => Array.from(item.clients)), ...(revoking ? targets : [])]),
        })
      }
      if (revoking) refreshing.delete(key)
      if (!revoking) {
        refreshing.add(key)
        pending.push({
          identity,
          event: { type: JolliGroupChatEvent.Event.Changed.type, data: { chatID } },
          clients: targets,
        })
      }
    }
    if (!overflow && !crowded) pending.push({ identity, event, clients: targets })
    if (relaying) return
    relaying = drain()
  }
  async function resetRelay() {
    if (recovery) {
      recovery.again = true
      return
    }
    const reset: Recovery = { again: false }
    recovery = reset
    // One failed read is no evidence of another account. A fresh check owns this reset's identity claim.
    const before = known
    const confirmed = await reconcileCredentials().then(
      (current) => JolliCredentialLifecycle.matches(before, current),
      () => false,
    )
    if (
      root.signal.aborted ||
      recovery !== reset ||
      JolliCredentialLifecycle.key(known) !== JolliCredentialLifecycle.key(before)
    )
      return
    // The unsafe clock still answers when the asynchronous clock was what failed.
    const published = Effect.runSyncExit(
      Effect.sync(() =>
        PubSub.publishUnsafe(events, {
          event: {
            id: Event.ID.create(),
            created: clock.currentTimeMillisUnsafe(),
            type: JolliGroupChatEvent.Event.Reset.type,
            data: confirmed ? { sameAccount: true } : {},
          },
          clients: new Set(clients.keys()),
        }),
      ),
    )
    if (Exit.isFailure(published)) warn("Group chat: could not publish relay reset", published.cause)
    reset.timer = later(1000, () => {
      if (recovery !== reset) return
      recovery = undefined
      // A dropped batch after the first reset still needs a final reread, even if the relay has recovered.
      if (reset.again) spawn(resetRelay())
    })
  }
  async function drain(): Promise<void> {
    await Promise.resolve()
    try {
      while (pending.length && !root.signal.aborted) {
        const batch = pending.slice(0, RelayBatchSize)
        // Prepare before the identity check: publishing this verified batch must not yield between frames.
        const created = await now()
        const current = await following(batch[0].identity)
        batch.forEach((item) => {
          const index = pending.indexOf(item)
          if (index < 0) return
          pending.splice(index, 1)
          if (
            !current ||
            root.signal.aborted ||
            item.identity !== batch[0].identity ||
            item.identity !== JolliCredentialLifecycle.key(known)
          )
            return
          PubSub.publishUnsafe(events, {
            event: { id: Event.ID.create(), created, ...item.event },
            clients: item.clients,
          })
          if (item.event.type === JolliGroupChatEvent.Event.Changed.type)
            refreshing.delete(JSON.stringify([item.identity, item.event.data.chatID]))
        })
      }
    } catch (error) {
      pending.length = 0
      refreshing.clear()
      warn("Group chat: could not relay queued events", error)
      if (root.signal.aborted) return
      await resetRelay()
    } finally {
      // Events queued while the failure was being checked come after the reset; relay them now.
      relaying = pending.length && !root.signal.aborted ? drain() : undefined
    }
  }
  function ensureNotifications(request: FeedRequest) {
    if (stopNotifications || !clients.size || root.signal.aborted) return
    const feed = notifications({
      chat: request.adapter.chat,
      send: request.adapter.send,
      request: () => groupChatRequestAs(request.key),
      current: () => following(request.key),
      refresh: (token) => run(options.auth.refused({ identity: request.credential, token })),
      event: (type, chatID) =>
        relay(
          request.key,
          type === "mention"
            ? { type: JolliGroupChatEvent.Event.Mention.type, data: { chatID: chatID ?? "" } }
            : { type: JolliGroupChatEvent.Event.ListChanged.type, data: chatID ? { chatID } : {} },
        ),
      pause,
      later,
      signal: AbortSignal.any([root.signal, request.adapter.abort.signal]),
    })
    stopNotifications = feed.stop
    spawn(
      feed.run.finally(() => {
        if (stopNotifications === feed.stop) stopNotifications = undefined
      }),
    )
  }
  async function groupChatRequestAs(identity: string) {
    const request = await currentGroupChatRequest()
    if (request.key !== identity) throw accountChanged()
    return request
  }
  async function withGroupChatAuth<A>(operation: (request: FeedRequest) => Promise<A>, identity?: string) {
    const request = await currentGroupChatRequest()
    if (identity !== undefined && request.key !== identity) throw accountChanged()
    ensureNotifications(request)
    const result = await operation(request).catch(async (error: unknown) => {
      if (!(await following(request.key))) throw accountChanged()
      if (!(error instanceof JolliApiError) || error.status !== 401) throw error
      await run(options.auth.refused({ identity: request.credential, token: request.token }))
      return operation(await groupChatRequestAs(request.key))
    })
    await assertCurrent(request.credential)
    return result
  }
  function chatRequest(request: FeedRequest, id: Jolli.GroupChatID) {
    const target = request.adapter.chat.chatRequest(request, id)
    return { ...target, request: { ...request, ...target.request } }
  }
  const fetchGroupResource = (
    request: FeedRequest,
    path: string,
    method = "GET",
    body?: object,
    signal?: AbortSignal,
  ) => request.adapter.chat.fetchGroupResource(request, path, method, body, signal)
  const postMessage = (request: FeedRequest, id: Jolli.GroupChatID, body: Jolli.GroupChatPost, signal: AbortSignal) =>
    request.adapter.chat.postMessage(request, id, body, signal)

  function keyOf(watch: Pick<Watch, "identity" | "id">) {
    return JSON.stringify([watch.identity, watch.id])
  }
  function dispose(watch: Watch) {
    watch.abort.abort()
    watch.timer?.abort()
    if (watches.get(keyOf(watch)) === watch) {
      watches.delete(keyOf(watch))
      watch.clients.forEach((client) => clients.get(client)?.delete(keyOf(watch)))
    }
  }
  /**
   * Ask the renderer to read the chat again, shortly, so a burst of events costs one read. The end of a
   * turn (`turn`) waits while an ask of ours is out: the ask ends with one refresh of its own, and the
   * subscription only repeats the frames its response stream relays. Anything else, a classmate's
   * message or a membership change, is read at once even then.
   */
  function changed(watch: Watch, turn = false) {
    if (turn && watch.sending) return
    watch.timer?.abort()
    watch.timer = later(150, () =>
      relay(watch.identity, { type: JolliGroupChatEvent.Event.Changed.type, data: { chatID: watch.id } }),
    )
  }
  async function revoked(watch: Watch) {
    if (watch.revoked) return
    watch.revoked = true
    const targets = new Set(watch.clients)
    dispose(watch)
    // The offline copy goes before anyone hears of the revocation, so nothing reads it afterwards.
    await options.cache
      ?.remove(watch.account, watch.id)
      .catch((error: unknown) => warn("Group chat: could not purge a revoked chat's offline copy", error))
    relay(watch.identity, { type: JolliGroupChatEvent.Event.Revoked.type, data: { chatID: watch.id } }, targets)
  }
  /** Access may have changed: the offline copy waits for a read to confirm it, and the renderer reads. */
  function accessUnsettled(watch: Watch) {
    spawn(
      (options.cache?.unconfirm(watch.account, watch.id) ?? Promise.resolve())
        .catch((error: unknown) => warn("Group chat: could not mark an offline copy unconfirmed", error))
        .then(() => changed(watch)),
    )
  }
  /**
   * A refusal on the way to a live stream that `accessRevoked` (core) does not count as lost access: jolliedu
   * also answers 403 and 404 for a request it could not place (no tenant context, a topic prefix it does not
   * recognise, a service it lacks). The offline copy stops being served at once, and the renderer's read of
   * the chat decides by the same rule. A 403 asking for SSO sign-in is neither.
   */
  function accessInDoubt(error: unknown) {
    return (
      error instanceof JolliApiError &&
      !accessRevoked(error) &&
      error.code !== "sso_required" &&
      (error.status === 403 || error.status === 404)
    )
  }

  const terminal = new Set(["processing_complete", "message_complete", "cancelled", "error", "agent_turn_orphaned"])
  const turnStarts = new Set(["message_received", "typing", "turn_start"])
  /** Relay answer text; a frame that starts a turn, or a catch-up (`truncated` given), clears the bubble first. */
  function forward(watch: Watch, frame: Frame, truncated?: boolean) {
    if (readers.has(watch.id)) return
    const reset = truncated !== undefined || turnStarts.has(frame.type)
    if (!reset && frame.type !== "content_chunk") return
    relay(watch.identity, {
      type: JolliGroupChatEvent.Event.Answer.type,
      data: {
        chatID: watch.id,
        type: frame.type,
        ...(typeof frame.content === "string" ? { content: frame.content } : {}),
        ...(typeof frame.seq === "number" ? { seq: frame.seq } : {}),
        ...(typeof frame.frameSeq === "number" ? { frameSeq: frame.frameSeq } : {}),
        ...(reset ? { reset: true, truncated: truncated === true } : {}),
      },
    })
  }

  async function watchGroupChat(id: Jolli.GroupChatID, clientID: string, active: boolean) {
    const request = await currentGroupChatRequest()
    const key = JSON.stringify([request.key, id])
    const owned = clients.get(clientID)
    if (!owned) return false
    const existing = watches.get(key)
    if (!active) {
      owned.delete(key)
      releaseLeases(clientID, [key])
      return true
    }
    ensureNotifications(request)
    owned.add(key)
    if (existing) {
      existing.clients.add(clientID)
      if (!existing.relay || existing.relay.signal.aborted) spawn(subscribe(existing))
      return true
    }
    const watch: Watch = {
      identity: request.key,
      credential: request.credential,
      account: request.identity,
      id,
      clients: new Set([clientID]),
      abort: new AbortController(),
      sending: false,
    }
    watches.set(key, watch)
    spawn(subscribe(watch))
    return true
  }

  /** The running turn so far; "refused" when the server will not let us join it, "failed" when it could not say. */
  async function turnBaseline(watch: Watch, signal: AbortSignal) {
    return withGroupChatAuth(async (request) => {
      const target = chatRequest(request, watch.id)
      const path = `${target.path}/turn-baseline`
      return Schema.decodeUnknownSync(TurnBaseline)(
        await groupJson(await fetchGroupResource(target.request, path, "GET", undefined, signal), path),
      )
    }, watch.identity).catch((error: unknown) => {
      if (!(error instanceof JolliApiError) || (error.status !== 403 && error.status !== 404)) return "failed" as const
      // Only participants join a running turn: the server just said this viewer reads the chat.
      if (error.code !== "not_allowed") return "failed" as const
      readers.add(watch.id)
      return "refused" as const
    })
  }

  async function subscribe(watch: Watch) {
    const relay = new AbortController()
    watch.relay = relay
    const signal = AbortSignal.any([watch.abort.signal, relay.signal])
    let failures = 0
    let streak = 0
    while (!signal.aborted) {
      const started = await now()
      const outcome = await followConnection(watch, signal).catch((error: unknown) => {
        warn("Group chat: subscription failed", error)
        return "failed" as const
      })
      if (signal.aborted) return
      if (outcome === "stop") {
        // Nothing to retry under this credential, which is no verdict on the chat: the next watch subscribes again.
        relay.abort()
        return
      }
      const duration = (await now()) - started
      failures = outcome === "failed" || (outcome === "opened" && duration < 10_000) ? failures + 1 : 0
      // A reconnect the server asked for is immediate, unless new connections keep being turned away at once.
      streak = outcome !== "reconnect" ? 0 : duration < 10_000 ? streak + 1 : 1
      await pause(
        failures ? backoff(failures) : outcome === "reconnect" ? (streak <= 3 ? 0 : backoff(streak - 3)) : 1000,
        signal,
      )
    }
  }

  /** One upstream connection: open it, join the running turn, and relay until it ends. */
  async function followConnection(watch: Watch, signal: AbortSignal) {
    const attempt = new AbortController()
    const cancel = () => attempt.abort()
    signal.addEventListener("abort", cancel, { once: true })
    let check: AbortController | undefined
    let opened = false
    let requested = false
    let token: string | undefined
    // Frames wait here while a turn baseline is fetched, then are reconciled against it.
    let hold: Frame[] | undefined = []
    let turn: unknown
    // The last frame sequence of `turn` already relayed, by the baseline or live: frames still in flight when the
    // baseline lands repeat it.
    let through = 0
    let joins = 0
    const reconnect = () => {
      requested = true
      attempt.abort()
    }
    const quiet = () => watch.sending || (turn !== undefined && turn === watch.ownTurn)
    const follow = (frame: Frame) => {
      // Frame sequences restart with every turn, so a new ask or another turn's start resets the watermark.
      if (frame.type === "typing" || (frame.type === "turn_start" && frame.turnId !== turn)) through = 0
      if (frame.type === "typing") turn = undefined
      if (frame.type === "turn_start") turn = frame.turnId
      if (typeof frame.frameSeq === "number" && frame.frameSeq <= through) return
      if (typeof frame.frameSeq === "number") through = frame.frameSeq
      if (terminal.has(frame.type)) changed(watch, true)
      if (!quiet()) forward(watch, frame)
    }
    const join = async (release?: () => void) => {
      const generation = ++joins
      hold ??= []
      const data = readers.has(watch.id) ? "refused" : await turnBaseline(watch, attempt.signal)
      if (generation !== joins || attempt.signal.aborted) return
      release?.()
      const held = hold ?? []
      hold = undefined
      const running = data !== "refused" && data !== "failed" && data.running ? data : undefined
      turn = running?.frames?.find((frame) => frame.type === "turn_start")?.turnId
      through = running?.throughFrameSeq ?? 0
      if (data === "refused") {
        // Readers follow the record, not a running turn: what arrives only says when to read it again.
        held.forEach(follow)
        return changed(watch)
      }
      if (!quiet()) {
        // A catch-up that is a prefix, or none at all, must not pass for the whole answer.
        forward(watch, { type: "baseline" }, data === "failed" || data.truncated === true)
        if (running && !running.truncated) running.frames?.forEach((frame) => forward(watch, frame))
      }
      // Everything held before the joined turn's own start is in the baseline or belongs to an earlier turn; a
      // typing frame there is that turn's, and replaying it would wipe the catch-up.
      const start =
        turn === undefined ? -1 : held.findIndex((frame) => frame.type === "turn_start" && frame.turnId === turn)
      held.forEach((frame, index) => {
        if (index > start) follow(frame)
      })
      changed(watch)
    }
    const rejoin = (release: () => void) => join(release)
    // One catch for every step of opening and following the stream, each of which can fail the same few
    // ways; the finally releases the attempt's timer, listener and re-join hook however it ends.
    try {
      const request = await currentGroupChatRequest()
      if (request.key !== watch.identity) return "stop"
      token = request.token
      const target = chatRequest(request, watch.id)
      const publicId = parseGroupChatID(watch.id).publicId
      const hub = await openHub(
        request.adapter.chat,
        target.request,
        { type: "convo", id: publicId },
        attempt.signal,
        request.adapter.send,
        later,
      )
      if (hub && hub.token.topics.length !== 1) throw new Error("A conversation subscription must have one topic")
      const response =
        hub?.response ??
        (await fetchGroupResource(target.request, `${target.path}/stream`, "GET", undefined, attempt.signal))
      opened = true
      const receive = (frame: Frame): void => {
        if (attempt.signal.aborted) return
        if (frame.type === "conversation_frames") {
          frame.frames?.forEach((item) => {
            const decoded = frameOf(item)
            if (decoded) receive(decoded)
          })
          return
        }
        if (frame.type === "session_revoked") {
          spawn(revoked(watch))
          return
        }
        // The hub moved this conversation to a new topic or lost its place: subscribe again and re-join.
        if (frame.type === "conversation_access_changed" || frame.type === "conversation_stream_reset")
          return reconnect()
        if (frame.type === "membership_changed") {
          accessUnsettled(watch)
          // A hub topic belongs to one membership epoch, so the new membership needs a new subscription.
          if (hub) reconnect()
          return
        }
        // A hand-in, a reopen or a change of who may write can come with no message: each is the chat changing.
        if (frame.type === "group_message_added" || frame.type === "group_governance_changed") return changed(watch)
        if (hold) {
          hold.push(frame)
          return
        }
        follow(frame)
      }
      if (hub?.token.accessProof) {
        // The token can be minted for a topic that rotates before the hub subscribes, so the topic is checked
        // once open and again every 30 s.
        const access = { id: publicId, topic: hub.token.topics[0], proof: hub.token.accessProof }
        const verify = () =>
          spawn(
            withGroupChatAuth(
              async (fresh) =>
                Schema.decodeUnknownSync(Schema.Struct({ current: Schema.Boolean }))(
                  await groupJson(
                    await fetchGroupResource(
                      chatRequest(fresh, watch.id).request,
                      "/api/mercure/conversation-access",
                      "POST",
                      access,
                      attempt.signal,
                    ),
                    "/api/mercure/conversation-access",
                  ),
                ),
              watch.identity,
            )
              .then((result) => {
                if (!result.current) reconnect()
              })
              .catch((error: unknown) => {
                if (attempt.signal.aborted) return
                if (accessRevoked(error)) return spawn(revoked(watch))
                if (accessInDoubt(error)) return accessUnsettled(watch)
                if (error instanceof JolliApiError && error.code === "sso_required") changed(watch)
                // A check that could not be made says nothing about access, so the stream carries on.
                warn("Group chat: could not verify conversation access", error)
              }),
          )
        verify()
        check = new AbortController()
        const checking = AbortSignal.any([attempt.signal, check.signal])
        spawn(
          (async () => {
            while (!checking.aborted) {
              await pause(30_000, checking)
              if (!checking.aborted) verify()
            }
          })(),
        )
      }
      watch.rejoin = rejoin
      const drain = (async () => {
        for await (const frame of readFrames(response, undefined, later)) {
          if (!(await following(watch.identity)) || attempt.signal.aborted) break
          receive(frame)
        }
      })()
      // Once the stream is over, a baseline still in flight has nothing left to join.
      void drain.catch(() => undefined).finally(cancel)
      await join()
      await drain
      return "opened"
    } catch (error) {
      if (signal.aborted) return "stop"
      if (requested) return "reconnect"
      if (accessRevoked(error)) {
        await revoked(watch)
        return "stop"
      }
      // Retried with backoff like any failure, after the renderer has been told to read the chat.
      if (accessInDoubt(error)) accessUnsettled(watch)
      // An SSO sign-in the server wants is no loss of access: the renderer reads the chat to learn what it is.
      if (error instanceof JolliApiError && error.code === "sso_required") changed(watch)
      const refusal =
        error instanceof JolliApiError && error.status === 401 && token !== undefined
          ? await run(options.auth.refused({ identity: watch.credential, token })).then(
              () => undefined,
              (cause: unknown) => cause,
            )
          : error
      if (signedOut(refusal) || !(await following(watch.identity))) return "stop"
      return opened ? "opened" : "failed"
    } finally {
      check?.abort()
      attempt.abort()
      signal.removeEventListener("abort", cancel)
      if (watch.rejoin === rejoin) watch.rejoin = undefined
    }
  }

  /** Return on admission, while one background reader owns the sender's SSE until it settles. */
  async function sendGroupChatMessage(id: Jolli.GroupChatID, body: Jolli.GroupChatPost): Promise<void> {
    const request = await currentGroupChatRequest()
    const key = JSON.stringify([request.key, id])
    if (body.mentionedAssistantId === undefined) {
      // A plain message answers with JSON in time: no stream to follow and no ask to keep track of.
      await withGroupChatAuth(async (fresh) => {
        const response = await postMessage(fresh, id, body, AbortSignal.timeout(30_000))
        await response.body?.cancel()
      }, request.key)
      const watch = watches.get(key)
      if (watch) return changed(watch)
      return emit({ type: JolliGroupChatEvent.Event.Changed.type, data: { chatID: id } }, request.key)
    }
    const watch = watches.get(key) ?? {
      identity: request.key,
      credential: request.credential,
      account: request.identity,
      id,
      clients: new Set<string>(),
      abort: new AbortController(),
      sending: false,
    }
    watches.set(key, watch)
    if (watch.sending)
      throw new JolliApiError({
        path: "group-chat",
        status: 409,
        code: "agent_busy",
        message: "An agent is already answering",
      })
    watch.sending = true
    return new Promise<void>((resolve, reject) => {
      let accepted = false
      let ended = false
      const admission = new AbortController()
      const timer = later(30_000, () => {
        if (accepted) return
        admission.abort()
        reject(new JolliApiError({ path: "group-chat", message: "Message admission timed out" }))
      })
      spawn(
        (async () => {
          const response = await withGroupChatAuth(
            (fresh) => postMessage(fresh, id, body, AbortSignal.any([watch.abort.signal, admission.signal])),
            request.key,
          )
          if (!response.headers.get("content-type")?.includes("text/event-stream")) {
            await response.body?.cancel()
            accepted = true
            resolve()
            return
          }
          // No `conversation_frames` to unpack here: the server batches frames only when it publishes to
          // Mercure, and writes this response one frame at a time. The subscription unpacks the batches.
          for await (const frame of readFrames(response, undefined, later)) {
            // A buffered chunk may outlive its credential while its frames are consumed.
            root.signal.throwIfAborted()
            if (!(await following(request.key))) throw accountChanged()
            watch.abort.signal.throwIfAborted()
            if (frame.type === "message_received") {
              accepted = true
              timer.abort()
              resolve()
            }
            if (frame.type === "error" && !accepted)
              // A refusal is never "no answer": one without a code still reads as refused, so the
              // composer frees the request id instead of keeping it for a retry of a lost send.
              throw new JolliApiError({
                path: "group-chat",
                code: typeof frame.code === "string" ? frame.code : "message_refused",
                message: "Message was refused",
              })
            if (frame.type === "turn_start") watch.ownTurn = frame.turnId
            forward(watch, frame)
            if (terminal.has(frame.type)) ended = true
          }
          if (!accepted) throw new JolliApiError({ path: "group-chat", message: "Message admission was not confirmed" })
        })()
          // Once admitted, a failure only ends the relay: the send itself has already been answered.
          .catch(async (error: unknown) => {
            if (!accepted)
              reject(
                await following(request.key).then(
                  (current) => (current ? error : accountChanged()),
                  () => error,
                ),
              )
          })
          .finally(async () => {
            timer.abort()
            const settle = () => {
              watch.sending = false
              if (!ended) watch.ownTurn = undefined
            }
            // Refused, or cut off before its end: whatever turn runs now, ours or someone else's, is joined again
            // on the subscription, which stays quiet until that join takes over.
            if (!ended && watch.rejoin && !watch.abort.signal.aborted)
              await watch.rejoin(settle).catch((error: unknown) => warn("Group chat: could not re-join a turn", error))
            settle()
            watch.timer?.abort()
            if (!watch.revoked)
              relay(watch.identity, { type: JolliGroupChatEvent.Event.Changed.type, data: { chatID: id } })
            if (!watch.clients.size) dispose(watch)
          }),
      )
    })
  }

  function releaseLeases(client: string, keys: Iterable<string>) {
    Array.from(keys).forEach((key) => {
      const watch = watches.get(key)
      if (!watch) return
      watch.clients.delete(client)
      if (watch.clients.size) return
      watch.relay?.abort()
      if (!watch.sending) dispose(watch)
    })
  }
  yield* JolliCredentialLifecycle.watch(options.auth, options.bus, () =>
    Effect.promise(() => reconcileCredentials()).pipe(Effect.asVoid),
  )
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      root.abort()
      adapter?.abort.abort()
      adapter?.chat.reset()
      stopStreams()
      await Promise.allSettled(Array.from(tasks))
      await relaying
      await run(PubSub.shutdown(events))
    }),
  )
  return {
    events: Stream.fromPubSub(events).pipe(Stream.map((item) => item.event)),
    eventsFor: (clientID: string) =>
      Stream.fromPubSub(events).pipe(
        Stream.filter((item) => item.clients.has(clientID)),
        Stream.map((item) => item.event),
      ),
    connect: (clientID: string) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const previous = clients.get(clientID)
          if (previous) releaseLeases(clientID, previous)
          const owned = new Set<string>()
          clients.set(clientID, owned)
          spawn(
            currentGroupChatRequest()
              .then(ensureNotifications)
              .catch((error: unknown) => {
                if (!signedOut(error)) throw error
              }),
          )
          return owned
        }),
        (owned) =>
          Effect.sync(() => {
            if (clients.get(clientID) !== owned) return
            clients.delete(clientID)
            if (!clients.size) {
              stopNotifications?.()
              stopNotifications = undefined
            }
            releaseLeases(clientID, owned)
          }),
      ).pipe(Effect.asVoid),
    watch: (clientID: string, chatID: Jolli.GroupChatID, active: boolean) =>
      attempt(() => watchGroupChat(chatID, clientID, active)),
    access: (chatID: Jolli.GroupChatID, access: Jolli.GroupChat["access"]) =>
      Effect.sync(() => {
        if (access === "reader") {
          readers.add(chatID)
          return
        }
        readers.delete(chatID)
      }),
    refreshList: (identity: AccountIdentity) =>
      attempt(async () => {
        await assertCurrent(identity)
        relay(JolliCredentialLifecycle.key(identity) ?? "", {
          type: JolliGroupChatEvent.Event.ListChanged.type,
          data: {},
        })
      }),
    sendMessage: (chatID: Jolli.GroupChatID, body: Jolli.GroupChatPost) =>
      attempt(() => sendGroupChatMessage(chatID, body)),
    request: () =>
      attempt(async () => {
        const request = await currentGroupChatRequest()
        return {
          identity: request.credential,
          request: {
            origin: request.origin,
            token: request.token,
            identity: request.identity,
            tenantSlug: request.tenantSlug,
            scope: request.scope,
          },
        }
      }),
    readReference: (input: Jolli.ReferenceRequest) =>
      attempt(() => withGroupChatAuth((request) => request.adapter.reference.readJolliReference(request, input))),
    uploadAttachment: (chatID: Jolli.GroupChatID, incoming: Request) =>
      attempt(async () => {
        const request = await currentGroupChatRequest()
        const resources = await request.adapter.resources
        // Only gateway calls are retried: uploaded bytes must never be replayed when registration needs renewal.
        const result = await resources.uploadChatAttachment(
          (operation) => withGroupChatAuth(operation, request.key),
          chatID,
          incoming,
        )
        await assertCurrent(request.credential)
        return result
      }),
    authorized: <A>(
      operation: (
        request: GatewayRequest,
        chat: JolliGroupChat.Interface,
        resources: JolliGroupChatResources.Interface,
        reference: ReturnType<typeof JolliReference.make>,
      ) => Promise<A>,
      expected?: AccountIdentity,
    ) =>
      attempt(() =>
        withGroupChatAuth(
          async (request) =>
            operation(request, request.adapter.chat, await request.adapter.resources, request.adapter.reference),
          JolliCredentialLifecycle.key(expected),
        ),
      ),
  }
})

export type Interface = Effect.Success<ReturnType<typeof make>>
export class Service extends Context.Service<Service, Interface>()("@opencode/JolliGroupChatFeed") {}
export const node = makeGlobalNode({
  service: Service,
  layer: Layer.effect(
    Service,
    Effect.gen(function* () {
      const auth = yield* JolliAuth.Service
      const bus = yield* Bus.Service
      const cache = yield* JolliGroupChatCache.Service
      const host = yield* JolliHost.Service
      const send = yield* FetchHttpClient.Fetch
      const scope = yield* Scope.Scope
      const context = yield* Effect.context<HttpClient.HttpClient>()
      const run = Effect.runPromiseWith(context)
      // The global feed is built only when Jolli is actually used, and belongs to the server rather than its first client.
      const get = yield* Effect.cached(
        make({
          auth,
          bus,
          cache,
          send,
          readCatalog: async (_request, expectedIdentity) => {
            const snapshot = await run(host.cached())
            return snapshot && JolliCredentialLifecycle.matches(snapshot.identity, expectedIdentity)
              ? snapshot.catalog
              : undefined
          },
        }).pipe(Effect.provideContext(context), Scope.provide(scope)),
      )
      return Service.of({
        events: Stream.unwrap(Effect.map(get, (feed) => feed.events)),
        eventsFor: (clientID) => Stream.unwrap(Effect.map(get, (feed) => feed.eventsFor(clientID))),
        connect: (clientID) => Effect.flatMap(get, (feed) => feed.connect(clientID)),
        watch: (clientID, chatID, active) => Effect.flatMap(get, (feed) => feed.watch(clientID, chatID, active)),
        access: (chatID, access) => Effect.flatMap(get, (feed) => feed.access(chatID, access)),
        refreshList: (identity) => Effect.flatMap(get, (feed) => feed.refreshList(identity)),
        sendMessage: (chatID, body) => Effect.flatMap(get, (feed) => feed.sendMessage(chatID, body)),
        request: () => Effect.flatMap(get, (feed) => feed.request()),
        readReference: (input) => Effect.flatMap(get, (feed) => feed.readReference(input)),
        uploadAttachment: (chatID, incoming) => Effect.flatMap(get, (feed) => feed.uploadAttachment(chatID, incoming)),
        authorized: (operation, expected) => Effect.flatMap(get, (feed) => feed.authorized(operation, expected)),
      })
    }),
  ),
  deps: [JolliAuth.node, Bus.node, JolliGroupChatCache.node, JolliHost.node, httpClient, httpFetch],
})
