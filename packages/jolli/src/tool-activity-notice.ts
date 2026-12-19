/**
 * TELLING THE STUDENT ABOUT THE SCHOOL'S ACTIVITY REPORT, AS THE TUI AND THE DESKTOP APP BOTH DO: which notice to ask
 * about, when it may go on screen, and what counts as seen. The words are the server's
 * (`experimental.jolli.toolActivity.notice.get`); the screens draw their own dialog.
 *
 * ⚠ IT NEVER HOLDS UP THE PROMPT. A check runs beside the session: nothing waits for it, and a notice nobody has
 * confirmed only means nothing is captured (Core reads the acknowledgement before it captures a call). A failed read or
 * acknowledgement ends the check quietly, and the next check asks again. No client timeout, as in v1: the server caps
 * the settings read behind a notice at two seconds, and a check that never answers holds nothing up.
 *
 * ⚠ ONLY THE CONFIRM COUNTS AS SEEN. Esc, a click outside, another dialog replacing it or a sign-in change close the
 * notice unseen; it comes back at the next check, and the view-again entry can show it until then.
 *
 * ⚠ NEVER OVER ANOTHER DIALOG. A pending notice waits until the screen has no dialog, then shows.
 *
 * ⚠ ONE CHECK AT A TIME, so two notices never stack. A check for the course already in hand joins it; one for another
 * course waits its turn, the latest such request winning.
 *
 * ⚠ THE BROWSER APP IMPORTS THIS FILE. Keep it to plain values: nothing here may reach a host service or a Node builtin.
 */
export * as JolliToolActivityNotice from "./tool-activity-notice.js"

/** A notice the server says the student still has to see, and the sign-in it was read for. */
export type Pending = {
  readonly courseId: string
  readonly version: number
  readonly text: string
  /** Handed back on acknowledgement: the server refuses it for any other sign-in. */
  readonly signIn: string
}

/** What `experimental.jolli.toolActivity.notice.get` answers. */
export type Answer = {
  readonly pending: boolean
  readonly version: number
  readonly text: string
  readonly signIn: string | null
}

/**
 * One check at a time. `attempt` names the current read or dialog, so the answer of a superseded one changes nothing.
 * `next` is the course whose check waits for this one.
 */
export type State =
  /** No check. `dismissed` is a notice closed unseen, which the view-again entry still shows. */
  | { readonly type: "idle"; readonly attempt: number; readonly dismissed?: Pending }
  | { readonly type: "reading"; readonly attempt: number; readonly courseId: string; readonly next?: string }
  /** Pending, while another dialog is open. */
  | { readonly type: "waiting"; readonly attempt: number; readonly notice: Pending; readonly next?: string }
  | { readonly type: "showing"; readonly attempt: number; readonly notice: Pending; readonly next?: string }
  | { readonly type: "acknowledging"; readonly attempt: number; readonly notice: Pending; readonly next?: string }

export type Event =
  /** A course session opened, or a run started in one. */
  | { readonly type: "check"; readonly courseId: string }
  /** The read ended: the pending notice, or undefined when there is none or the read failed. */
  | { readonly type: "read"; readonly attempt: number; readonly notice: Pending | undefined }
  /** No dialog is open. */
  | { readonly type: "free" }
  /** The student asked to see the notice again. */
  | { readonly type: "view" }
  /** The student pressed the notice's own confirm. */
  | { readonly type: "confirmed"; readonly attempt: number }
  /** The notice left the screen any other way. */
  | { readonly type: "closed"; readonly attempt: number }
  /** The acknowledgement ended; `recorded` is false when the server refused it or it failed. */
  | { readonly type: "acknowledged"; readonly attempt: number; readonly recorded: boolean }
  /** Another sign-in: whatever was read or shown was for the previous one. */
  | { readonly type: "reset" }

export type Effect =
  | { readonly type: "read"; readonly attempt: number; readonly courseId: string }
  | { readonly type: "show"; readonly attempt: number; readonly notice: Pending }
  | { readonly type: "acknowledge"; readonly attempt: number; readonly notice: Pending }
  | { readonly type: "hide" }

export const initial: State = { type: "idle", attempt: 0 }

const none: readonly Effect[] = []

export function transition(state: State, event: Event): { readonly state: State; readonly effects: readonly Effect[] } {
  if (event.type === "check") return check(state, event.courseId)

  if (event.type === "reset")
    return {
      state: { type: "idle", attempt: state.attempt + 1 },
      effects: state.type === "showing" ? [{ type: "hide" }] : none,
    }

  if (event.type === "free")
    return state.type === "waiting" ? show({ ...state, type: "showing" }) : { state, effects: none }

  if (event.type === "view") {
    if (state.type === "waiting") return show({ ...state, type: "showing" })

    if (state.type === "idle" && state.dismissed)
      return show({ type: "showing", attempt: state.attempt + 1, notice: state.dismissed })

    return { state, effects: none }
  }

  if (event.attempt !== state.attempt) return { state, effects: none }

  if (event.type === "read") {
    if (state.type !== "reading") return { state, effects: none }

    if (!event.notice) return finish(state)

    return { state: { type: "waiting", attempt: state.attempt, notice: event.notice, next: state.next }, effects: none }
  }

  if (event.type === "confirmed") {
    if (state.type !== "showing") return { state, effects: none }

    return {
      state: { ...state, type: "acknowledging" },
      effects: [{ type: "acknowledge", attempt: state.attempt, notice: state.notice }],
    }
  }

  if (event.type === "closed") return state.type === "showing" ? finish(state, state.notice) : { state, effects: none }

  if (state.type !== "acknowledging") return { state, effects: none }

  // A refused or failed acknowledgement leaves the notice pending on the server; the view-again entry keeps it.
  return finish(state, event.recorded ? undefined : state.notice)
}

/** The notice an answer asks to show; none without a sign-in to hand back. */
export function pendingOf(courseId: string, answer: Answer): Pending | undefined {
  if (!answer.pending || !answer.signIn) return undefined

  return { courseId, version: answer.version, text: answer.text, signIn: answer.signIn }
}

/** The notice the view-again entry shows, if any. */
export function viewable(state: State) {
  if (state.type === "idle") return state.dismissed

  return state.type === "reading" ? undefined : state.notice
}

/**
 * Runs the checks against the server and the screen. The screen dispatches `free` while no dialog is open and `view`
 * from its view-again entry; `check` and `reset` come from the session and sign-in it follows.
 */
export function createDriver(io: {
  /** Reads the notice for a course's org. */
  readonly read: (courseId: string) => Promise<Answer>
  /** Records that the student saw it. */
  readonly acknowledge: (input: {
    readonly courseId: string
    readonly version: number
    readonly signIn: string
  }) => Promise<{ readonly acknowledged: boolean }>
  /** Opens the dialog. Exactly one of `answer`'s callbacks should follow, the first one counting. */
  readonly show: (notice: Pending, answer: { readonly confirmed: () => void; readonly closed: () => void }) => void
  /** Closes the dialog `show` opened, if it is still open. */
  readonly hide: () => void
  /** Called with every new state, for a screen that derives from it. */
  readonly changed: (state: State) => void
  /** A read or acknowledgement failed; nothing else happens. */
  readonly failed: (what: "read" | "acknowledge", error: unknown) => void
}) {
  let state = initial

  const dispatch = (event: Event) => {
    const next = transition(state, event)

    if (next.state === state) return
    state = next.state
    io.changed(state)
    next.effects.forEach(run)
  }

  const run = (effect: Effect) => {
    if (effect.type === "hide") return io.hide()

    if (effect.type === "show")
      return io.show(effect.notice, {
        confirmed: () => dispatch({ type: "confirmed", attempt: effect.attempt }),
        closed: () => dispatch({ type: "closed", attempt: effect.attempt }),
      })

    if (effect.type === "read")
      return void io.read(effect.courseId).then(
        (answer) => dispatch({ type: "read", attempt: effect.attempt, notice: pendingOf(effect.courseId, answer) }),
        (error: unknown) => {
          io.failed("read", error)
          dispatch({ type: "read", attempt: effect.attempt, notice: undefined })
        },
      )

    void io
      .acknowledge({
        courseId: effect.notice.courseId,
        version: effect.notice.version,
        signIn: effect.notice.signIn,
      })
      .then(
        (answer) => dispatch({ type: "acknowledged", attempt: effect.attempt, recorded: answer.acknowledged }),
        (error: unknown) => {
          io.failed("acknowledge", error)
          dispatch({ type: "acknowledged", attempt: effect.attempt, recorded: false })
        },
      )
  }

  return { dispatch, state: () => state }
}

function check(state: State, courseId: string): { readonly state: State; readonly effects: readonly Effect[] } {
  if (state.type === "idle") return read(state.attempt + 1, courseId)

  const current = state.type === "reading" ? state.courseId : state.notice.courseId

  if (current === courseId || state.next === courseId) return { state, effects: none }

  return { state: { ...state, next: courseId }, effects: none }
}

function show(state: Extract<State, { type: "showing" }>) {
  return { state, effects: [{ type: "show", attempt: state.attempt, notice: state.notice }] satisfies Effect[] }
}

function read(attempt: number, courseId: string) {
  return {
    state: { type: "reading", attempt, courseId } satisfies State,
    effects: [{ type: "read", attempt, courseId }] satisfies Effect[],
  }
}

/** The check is over: the waiting course's check starts, or the screen goes idle. */
function finish(state: Exclude<State, { type: "idle" }>, dismissed?: Pending) {
  if (state.next) return read(state.attempt + 1, state.next)

  return { state: { type: "idle", attempt: state.attempt, dismissed } satisfies State, effects: none }
}
