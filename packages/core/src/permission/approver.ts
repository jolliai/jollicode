export * as Approver from "./approver"

import { Clock, Deferred, Duration, Effect } from "effect"
import { APPROVER_HEADER, APPROVER_HEADERS } from "./approver-header"

const GRACE = Duration.toMillis("30 seconds")
const EVERY = APPROVER_HEADERS[APPROVER_HEADER]

/** Which requests a client shows to its user. */
export interface Coverage {
  /** The only directory whose events it gets. */
  readonly directory?: string
  /** The only sessions whose requests it shows, together with those of their direct subagents. */
  readonly sessions?: readonly string[]
  /** Whether it listens on `/api/event`. */
  readonly native?: boolean
}

/** A request that waits for the user. */
export interface Asked {
  readonly directory: string
  /** The session that asks and its parent. */
  readonly sessions?: readonly string[]
  /** Whether it is a `permission.v2.asked`, from a session of the native API. */
  readonly native?: boolean
}

type Client = Coverage & {
  /** Set when it left: until then it may only have lost its connection. */
  until?: number
}

// For the whole process, as the event subscriptions and every open project share it.
const clients = new Set<Client>()
let changed = Deferred.makeUnsafe<void>()

const announce = Effect.suspend(() => {
  const previous = changed
  changed = Deferred.makeUnsafe<void>()
  return Deferred.succeed(previous, undefined)
})

/** What a subscription says about its client. Undefined when that does not show permission requests to its user. */
export const declared = (headers: Readonly<Record<string, string | undefined>>): Coverage | undefined => {
  const value = headers[APPROVER_HEADER]
  if (value === undefined) return
  return value === EVERY ? {} : { sessions: value.split(",") }
}

/** Counts a client as able to answer requests until the scope closes. */
export const connect = (coverage: Coverage = {}) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const client: Client = { ...coverage }
      clients.add(client)
      return client
    }).pipe(Effect.tap(() => announce)),
    (client) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        client.until = now + GRACE
        for (const item of clients) if (item.until !== undefined && item.until <= now) clients.delete(item)
        yield* announce
      }),
  )

const remaining = Clock.currentTimeMillis.pipe(
  Effect.map((now) => [...clients].filter((client) => (client.until ?? Infinity) > now)),
)

/** Waits until `done` is true of the clients that can answer. */
const waitUntil = (done: (clients: readonly Client[]) => Effect.Effect<boolean>) =>
  Effect.gen(function* () {
    while (true) {
      const change = changed
      const list = yield* remaining
      if (yield* done(list)) return
      const now = yield* Clock.currentTimeMillis
      const next = Math.min(...list.map((client) => client.until ?? Infinity))
      yield* next === Infinity
        ? Deferred.await(change)
        : Deferred.await(change).pipe(Effect.raceFirst(Effect.sleep(next - now)))
    }
  })

// Clients of the older routes do not know `permission.v2.asked`, and those of `/api/event` do not get `permission.asked`.
const answers = (client: Client, asked: Asked) =>
  (client.directory === undefined || client.directory === asked.directory) &&
  (client.sessions === undefined || client.sessions.some((id) => asked.sessions?.includes(id))) &&
  (client.native ?? false) === (asked.native ?? false)

/** Whether such a request can still be answered. */
export const present = (asked: Asked) =>
  remaining.pipe(Effect.map((list) => list.some((client) => answers(client, asked))))

/** Waits until nobody is there to answer such a request. */
export const absent = (asked: Asked) =>
  waitUntil((list) => Effect.succeed(!list.some((client) => answers(client, asked))))

/** Picks the sessions that the other server may have requests of. */
type Select = (sessions: readonly string[]) => Effect.Effect<readonly string[]>

/**
 * The header for a server whose events reach the clients of this one, but not those that get native events or the events
 * of one directory only.
 */
const header = Effect.fnUntraced(function* (list: readonly Client[], select: Select) {
  const all = list.filter((client) => client.directory === undefined && !client.native)
  if (all.some((client) => client.sessions === undefined)) return EVERY
  const sessions = [...new Set(all.flatMap((client) => client.sessions ?? []))].sort()
  if (!sessions.length) return
  return (yield* select(sessions)).join(",") || undefined
})

export const forwarded = (select: Select) => remaining.pipe(Effect.flatMap((list) => header(list, select)))

/** Waits until `forwarded` is no longer `value`. */
export const changedFrom = (value: string | undefined, select: Select) =>
  waitUntil((list) => header(list, select).pipe(Effect.map((now) => now !== value)))

/** Makes `changedFrom` look again, for when `select` would now pick other sessions. */
export const reselect = announce

/** What the agent is told. */
export const REFUSED =
  "This project is not trusted, so every shell command needs the user's approval, and no client that could ask the user is connected. Do not try again. Tell the user that they can run `jollicode trust` in the project to review and trust it."
