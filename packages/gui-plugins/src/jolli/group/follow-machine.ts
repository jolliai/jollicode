// Keeping the open group chat followed: read again on its own when a read or the live watch did not get through, and
// at the moment its write access changes. Ported from v1 `createGroupChatFollow` (#93).
import type { GroupResult } from "./types"

export const MIN_FOLLOW_DELAY_MS = 2_000

export const MAX_FOLLOW_DELAY_MS = 60_000

// Longer waits overflow setTimeout's 32-bit delay and fire at once.
const MAX_TIMER_MS = 2_147_483_647

export type FollowTimer = "retry" | "boundary"

export type FollowState =
  | { readonly type: "stopped" }
  | {
      readonly type: "following"
      readonly chat: string
      /** The last read reached the server: not unreachable, an offline copy, nor a refusal that passes. */
      readonly reached: boolean
      readonly watch: "idle" | "pending" | "ok" | "failed"
      /** The retry timer's current wait; 0 while nothing needs another try. */
      readonly retry: number
      /** The scheduled read at the write boundary, and whether that boundary was already due when it was read. */
      readonly boundary?: { readonly wait: number; readonly due: boolean }
      /** The wait after a boundary that stayed due, which backs off like a failed read. */
      readonly boundaryBackoff: number
      /** A timer elapsed while the page was hidden; the read waits for it to be shown. */
      readonly hidden: boolean
    }

export type FollowEvent =
  | { readonly type: "start"; readonly chat: string }
  | { readonly type: "stop" }
  /** A read of the chat answered. `boundary` is its `writeRefreshAfterMs`, given only to a reader who may write. */
  | { readonly type: "read"; readonly chat: string; readonly reached: boolean; readonly boundary?: number | null }
  | { readonly type: "watching"; readonly chat: string }
  | { readonly type: "watched"; readonly chat: string; readonly ok: boolean }
  | { readonly type: "elapsed"; readonly timer: FollowTimer; readonly hidden: boolean }
  | { readonly type: "shown" }

export type FollowEffect =
  | { readonly type: "schedule"; readonly timer: FollowTimer; readonly delay: number }
  | { readonly type: "cancel"; readonly timer: FollowTimer }
  | { readonly type: "read" }
  | { readonly type: "watch" }

// Refusals that say nothing lasting about the chat: asked again later, the same read may be answered.
const PASSING_REFUSALS: readonly string[] = [
  "tenant_resolution_failed",
  "tenant_mismatch",
  "account_changed",
  "sso_required",
]

/** A refusal that turns the request away for now (a timeout, a rate limit, an org not placed yet), not for good. */
export function refusalPasses(result: Pick<GroupResult, "status" | "code" | "httpStatus">) {
  return (
    result.status === "refused" &&
    (result.httpStatus === 408 ||
      result.httpStatus === 429 ||
      (result.code !== undefined && PASSING_REFUSALS.includes(result.code)))
  )
}

/**
 * A read of the chat as the follow takes it. It reached the server unless it was unanswered, unreachable, an offline
 * copy, or a refusal that passes; only a reader who may write waits for the write boundary.
 */
export function followRead(chat: string, result: GroupResult | undefined): FollowEvent {
  const reached = !!result && result.status !== "unreachable" && result.source !== "cache" && !refusalPasses(result)

  const boundary =
    result?.status === "ok" && result.chat && result.chat.access !== "reader"
      ? result.chat.group.assignmentChat?.writeRefreshAfterMs
      : undefined

  return { type: "read", chat, reached, boundary }
}

/** The next state and the work the driver does for it. */
export type FollowStep = { readonly state: FollowState; readonly effects: readonly FollowEffect[] }

const STOPPED: FollowState = Object.freeze({ type: "stopped" })

const NONE: readonly FollowEffect[] = Object.freeze([])

const CANCEL_BOTH: readonly FollowEffect[] = Object.freeze([
  { type: "cancel", timer: "retry" },
  { type: "cancel", timer: "boundary" },
])

export function initialFollow(): FollowState {
  return STOPPED
}

export function transitionFollow(state: FollowState, event: FollowEvent): FollowStep {
  if (event.type === "start")
    return {
      state: {
        type: "following",
        chat: event.chat,
        reached: false,
        watch: "idle",
        retry: 0,
        boundaryBackoff: 0,
        hidden: false,
      },
      effects: CANCEL_BOTH,
    }

  if (state.type === "stopped") return { state, effects: NONE }

  if (event.type === "stop") return { state: STOPPED, effects: CANCEL_BOTH }

  if (event.type === "read") {
    if (event.chat !== state.chat) return { state, effects: NONE }
    const boundary = event.reached ? (event.boundary ?? undefined) : undefined
    const backoff = boundary === undefined || boundary >= MIN_FOLLOW_DELAY_MS ? 0 : state.boundaryBackoff

    if (boundary === undefined)
      return next({ ...state, reached: event.reached, boundary: undefined, boundaryBackoff: backoff }, [
        { type: "cancel", timer: "boundary" },
      ])

    const wait = Math.min(MAX_TIMER_MS, Math.max(boundary, backoff || MIN_FOLLOW_DELAY_MS))

    return next(
      {
        ...state,
        reached: event.reached,
        boundary: { wait, due: boundary < MIN_FOLLOW_DELAY_MS },
        boundaryBackoff: backoff,
      },
      [{ type: "schedule", timer: "boundary", delay: wait }],
    )
  }

  if (event.type === "watching") {
    if (event.chat !== state.chat || state.watch === "pending") return { state, effects: NONE }

    return { state: { ...state, watch: "pending" }, effects: NONE }
  }

  if (event.type === "watched") {
    if (event.chat !== state.chat) return { state, effects: NONE }

    return next({ ...state, watch: event.ok ? "ok" : "failed" }, NONE)
  }

  if (event.type === "elapsed") {
    if (event.timer === "boundary") {
      if (!state.boundary) return { state, effects: NONE }

      if (event.hidden) return { state: { ...state, boundary: undefined, hidden: true }, effects: NONE }

      // A boundary that is still due on the next read backs off like an unsuccessful follow.
      const backoff = state.boundary.due
        ? Math.min(state.boundary.wait * 2, MAX_FOLLOW_DELAY_MS)
        : state.boundaryBackoff

      return { state: { ...state, boundary: undefined, boundaryBackoff: backoff }, effects: [{ type: "read" }] }
    }

    if (state.retry === 0) return { state, effects: NONE }

    if (event.hidden) return { state: { ...state, hidden: true }, effects: NONE }

    return { state, effects: ask(state) }
  }

  if (!state.hidden) return { state, effects: NONE }

  return { state: { ...state, hidden: false }, effects: ask(state) }
}

/** Reads again, and watches again first when the watch is what failed. */
function ask(state: Extract<FollowState, { type: "following" }>): readonly FollowEffect[] {
  return state.watch === "failed" ? [{ type: "watch" }, { type: "read" }] : [{ type: "read" }]
}

/**
 * The retry timer after a read or watch answered. It starts over only once both got through, and a watch still on its
 * way leaves it as it is, so a watch that keeps failing backs off even while reads succeed.
 */
function next(state: Extract<FollowState, { type: "following" }>, effects: readonly FollowEffect[]): FollowStep {
  if (state.reached && state.watch === "pending") return { state, effects }

  if (state.reached && state.watch !== "failed")
    return { state: { ...state, retry: 0 }, effects: [...effects, { type: "cancel", timer: "retry" }] }

  const retry = Math.min(state.retry * 2 || MIN_FOLLOW_DELAY_MS, MAX_FOLLOW_DELAY_MS)

  return { state: { ...state, retry }, effects: [...effects, { type: "schedule", timer: "retry", delay: retry }] }
}

/**
 * The follow's driver: owns its two timers and turns the machine's effects into reads and watches. `visible` is the
 * page's visibility when a timer fires; call `dispatch({ type: "shown" })` when the page is shown again.
 */
export function createGroupFollow(input: {
  readonly read: () => void
  readonly watch: () => void
  readonly visible: () => boolean
}) {
  let state = initialFollow()
  const timers = new Map<FollowTimer, ReturnType<typeof setTimeout>>()

  const dispatch = (event: FollowEvent) => {
    const result = transitionFollow(state, event)

    state = result.state
    result.effects.forEach((effect) => {
      if (effect.type === "read") return input.read()

      if (effect.type === "watch") return input.watch()
      clearTimeout(timers.get(effect.timer))
      timers.delete(effect.timer)

      if (effect.type === "cancel") return
      const timer = effect.timer

      timers.set(
        timer,
        setTimeout(() => {
          timers.delete(timer)
          dispatch({ type: "elapsed", timer, hidden: !input.visible() })
        }, effect.delay),
      )
    })
  }

  return { dispatch, state: () => state }
}
