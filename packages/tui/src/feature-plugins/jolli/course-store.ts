// Which course and assistant the next session belongs to, ported from v1 `context/jolli.tsx`.
// Every decision about courses lives in `@opencode/jolli`; this file holds the fetch, the draft and the
// per-account memory that only a client has.
import { sameBinding, type CourseBinding } from "@opencode/jolli/binding"
import { Lookup } from "@opencode/jolli/lookup"
import type { Jolli } from "@opencode/schema/jolli"
import { Brand } from "@opencode/util/brand"
import { createEffect, createMemo, createSignal, on, onCleanup, untrack } from "solid-js"
import { createStore, produce, type Store } from "solid-js/store"

export type { CourseBinding }

export type RememberedCourse = { courseId: string; assistantId?: string }
export type RememberedCourses = { accounts: Record<string, RememberedCourse> }

export type Clock = {
  readonly now: () => number
  readonly schedule: (callback: () => void, delay: number) => () => void
}

export const systemClock: Clock = {
  now: () => Date.now(),
  schedule: (callback, delay) => {
    const timer = setTimeout(callback, delay)
    return () => clearTimeout(timer)
  },
}

export type CourseStoreInput = {
  /** Reads the catalogue; `fresh` bypasses the server's cache. */
  readonly load: (fresh: boolean) => Promise<Jolli.Catalog>
  /** Whether course sessions are on for the current location. Nothing is fetched while off. */
  readonly enabled: () => boolean
  readonly signedIn: () => boolean
  /** The open session's id and course binding, or undefined at home. */
  readonly session: () => { readonly id: string; readonly binding?: CourseBinding } | undefined
  readonly remembered: readonly [Store<RememberedCourses>, (mutation: (draft: RememberedCourses) => void) => unknown]
  readonly clock?: Clock
}

// Each sentence leads to a different next step, so the codes are not collapsed into one "unavailable".
const BLOCKED_REASON: Record<Lookup.CourseBlockedReason, string> = {
  draft: "not published yet",
  "not-yet": "not started yet",
  ended: "ended",
  archived: "archived",
  "no-assistants": "no assistants yet",
  "no-open-assistants": "no assistants open right now",
}

// A shared lab machine sees a new student every hour; the cap keeps the file small.
const MAX_ACCOUNTS = 8
const ANONYMOUS = "anonymous"

export function createCourseStore(input: CourseStoreInput) {
  const clock = input.clock ?? systemClock
  const [generation, setGeneration] = createSignal(0)
  const [consulted, setConsulted] = createSignal(false)
  const [now, setNow] = createSignal(new Date(clock.now()))
  const [store, setStore] = createStore<{
    courses: readonly Jolli.Course[]
    assistants: readonly Jolli.Assistant[]
    loaded: boolean
    status: Jolli.CatalogStatus
    account?: string
    draft?: CourseBinding
  }>({ courses: [], assistants: [], loaded: false, status: "unreachable" })

  let refreshedAt = Number.NEGATIVE_INFINITY
  let fresh = false
  // Callers that must know the outcome (the gate's "Check again") wait for the load their refresh starts.
  const settled: (() => void)[] = []
  const settle = () => settled.splice(0).forEach((resolve) => resolve())
  const refresh = (force = true) => {
    refreshedAt = clock.now()
    fresh ||= force
    const done = new Promise<void>((resolve) => settled.push(resolve))
    setGeneration((value) => value + 1)
    return done
  }

  // Only the latest request may land: a slow answer for a signed-out account must not overwrite a newer one.
  let asked = 0
  createEffect(
    on(
      () => [input.enabled(), input.signedIn(), generation()] as const,
      ([enabled, signedIn], previous) => {
        const ask = ++asked
        const force = fresh
        fresh = false
        if (!enabled) {
          setStore({ courses: [], assistants: [], loaded: false, status: "unreachable", account: undefined })
          settle()
          return
        }
        // The last answer belonged to the previous sign-in state; until the new one lands nothing is known, so a
        // fresh sign-in does not flash the signed-out "unreachable" answer as a gate.
        if (previous && (previous[0] !== enabled || previous[1] !== signedIn)) setStore("loaded", false)
        void input
          .load(force)
          .then((catalog) => {
            if (ask !== asked) return
            setStore(
              produce((draft) => {
                draft.courses = catalog.courses
                draft.assistants = catalog.assistants
                draft.status = catalog.status
                draft.account = catalog.account
                draft.loaded = true
              }),
            )
            setNow(new Date(clock.now()))
            settle()
          })
          .catch(() => {
            if (ask !== asked) return
            setStore({ loaded: true, status: "unreachable" })
            settle()
          })
      },
    ),
  )

  // Sign-out, or a different account, forgets the draft and lets the picker run again.
  let autoSelected = false
  const forgetStudent = () => {
    autoSelected = false
    setConsulted(false)
    setStore("draft", undefined)
  }
  createEffect(on(input.signedIn, (signedIn, was) => !signedIn && was && forgetStudent()))
  createEffect(
    on(
      () => store.account,
      (account, previous) => previous !== undefined && account !== previous && forgetStudent(),
    ),
  )

  const sessionID = () => input.session()?.id
  const current = createMemo<CourseBinding | undefined>(() =>
    input.session() ? input.session()?.binding : store.draft,
  )
  const startable = createMemo(() => store.courses.filter((item) => Lookup.canStartSession(store, item.id, now())))

  // Availability windows open and close on the clock, not on a fetch.
  createEffect(() => {
    const due = Lookup.nextWindowBoundaryAt(store.assistants, now())
    if (due === undefined) return
    onCleanup(Lookup.watchBoundary(due, () => setNow(new Date(clock.now())), clock))
  })

  const startableAssistants = (courseId: string | undefined) => {
    const course = Lookup.courseById(store, courseId)
    if (!course) return []
    return Lookup.startableAssistants(course, Lookup.assistantsForCourse(store, courseId), now())
  }
  const draftFor = (courseId: string, assistantId?: string) => {
    if (!Lookup.courseById(store, courseId)) return undefined
    const chosen = Lookup.pickAssistant(
      startableAssistants(courseId),
      assistantId ?? Lookup.defaultAssistantFor(store, courseId)?.id,
    )
    return chosen && { courseId, assistantId: chosen.id }
  }

  const accountKey = () => store.account ?? ANONYMOUS
  const [remembered, setRemembered] = input.remembered
  // Untracked: the memory is shared with other running TUIs, and an effect that followed it would write its own
  // course back every time another TUI wrote theirs.
  const remember = (binding: CourseBinding | undefined) =>
    untrack(() => {
      if (!binding) return
      const key = accountKey()
      const entry = { courseId: binding.courseId, assistantId: binding.assistantId }
      const existing = remembered.accounts[key]
      if (existing?.courseId === entry.courseId && existing.assistantId === entry.assistantId) return
      void setRemembered((draft) => {
        delete draft.accounts[key]
        draft.accounts[key] = entry
        const keys = Object.keys(draft.accounts)
        keys.slice(0, Math.max(0, keys.length - MAX_ACCOUNTS)).forEach((stale) => delete draft.accounts[stale])
      })
    })
  // Read only when choosing automatically, so another running TUI cannot move this one's draft.
  const rememberedDraft = () => {
    const last = remembered.accounts[accountKey()]
    if (!last || typeof last.courseId !== "string") return undefined
    const restored = draftFor(last.courseId, last.assistantId)
    if (!restored || !Lookup.canStartSession(store, restored.courseId, now())) return undefined
    return restored
  }
  const soleDraft = () => (startable().length === 1 ? draftFor(startable()[0].id) : undefined)

  createEffect(() => {
    if (!input.signedIn() || !store.loaded || sessionID() || store.draft || autoSelected) return
    const next = rememberedDraft() ?? soleDraft()
    if (next) {
      autoSelected = true
      setStore("draft", next)
    }
    setConsulted(true)
  })

  // An open session's course becomes the draft, so /new after resuming it keeps that course.
  createEffect(() => {
    const bound = input.session()?.binding
    if (!bound || !Lookup.canStartSession(store, bound.courseId, now())) return
    const next = draftFor(bound.courseId, bound.assistantId)
    if (!next) return
    if (!sameBinding(store.draft, next)) setStore("draft", next)
    // What the draft became, which is another assistant when the session's own has closed.
    remember(next)
  })

  // An assistant that closed under the draft is replaced by one that is open.
  createEffect(() => {
    const draft = store.draft
    if (!draft || sessionID() || !store.loaded || store.status !== "ok") return
    if (startableAssistants(draft.courseId).some((item) => item.id === draft.assistantId)) return
    const next = draftFor(draft.courseId)
    if (!next) autoSelected = false
    setStore("draft", next)
  })

  const noOpenAssistants = () =>
    store.courses.some((item) => Lookup.blockedReason(store, item, now()) === "no-open-assistants")
  const noCourses = () =>
    input.enabled() && input.signedIn() && store.loaded && store.status === "ok" && startable().length === 0

  return {
    loaded: () => store.loaded,
    status: () => store.status,
    account: () => store.account,
    refresh,
    /** Refreshes unless a refresh ran recently; for dialogs that open often. */
    recheck() {
      if (clock.now() - refreshedAt < Lookup.RECHECK_INTERVAL_MS) return
      refresh()
    },
    noCourses,
    noOpenAssistants: () => noCourses() && noOpenAssistants(),
    enrolled: () => store.courses.length > 0,
    unreachable: () => input.enabled() && input.signedIn() && store.loaded && store.status === "unreachable",
    current,
    course: createMemo(() => Lookup.courseById(store, current()?.courseId)),
    assistant: createMemo(() => Lookup.assistantById(store, current()?.assistantId)),
    courses: () => [...startable()],
    assistantsFor: startableAssistants,
    canStart: (courseId: string | undefined) => Lookup.canStartSession(store, courseId, now()),
    blockedReason: (course: Jolli.Course) => {
      const reason = Lookup.blockedReason(store, course, now())
      return reason && BLOCKED_REASON[reason]
    },
    locked: () => !!sessionID(),
    needsChoice: () =>
      needsCourseChoice({
        enabled: input.enabled(),
        signedIn: input.signedIn(),
        started: !!sessionID(),
        bound: !!current(),
        loaded: store.loaded,
        consulted: consulted(),
        startable: startable().length,
      }),
    blocked: () =>
      submissionBlocker({
        enabled: input.enabled(),
        signedIn: input.signedIn(),
        started: !!sessionID(),
        bound: !!current(),
        loaded: store.loaded,
        unreachable: store.status === "unreachable",
        courses: store.courses.length,
        startable: startable().length,
        noOpenAssistants: noOpenAssistants(),
      }),
    draft: {
      value: () => store.draft,
      setCourse(courseId: string) {
        const next = draftFor(courseId)
        setStore("draft", next)
        remember(next)
      },
      setAssistant(assistantId: string) {
        const courseId = store.draft?.courseId ?? Lookup.assistantById(store, assistantId)?.courseId
        if (!courseId) return
        const next = draftFor(courseId, assistantId)
        setStore("draft", next)
        remember(next)
      },
    },
  }
}

export type CourseStore = ReturnType<typeof createCourseStore>

/** Why a prompt cannot be sent yet, or undefined. Only course sessions are gated. */
export function submissionBlocker(input: {
  enabled: boolean
  signedIn: boolean
  started: boolean
  bound: boolean
  loaded: boolean
  unreachable: boolean
  courses: number
  startable: number
  noOpenAssistants: boolean
}) {
  if (!input.enabled) return undefined
  if (!input.signedIn) return "Signed out. Press /login to sign in again."
  if (input.started) return undefined
  if (input.bound) return undefined
  if (!input.loaded) return "Still loading your courses — try again in a moment."
  if (input.unreachable)
    return `Can't reach ${Brand.platform} for your courses — check your connection, then press /course.`
  if (input.courses === 0) return "No courses yet. Sign in with /login, or ask your instructor."
  if (input.startable === 0 && input.noOpenAssistants) return "No assistants are open right now — try again later."
  if (input.startable === 0) return "None of your courses can be started yet — press /course to see why."
  return "Choose a course before you start — press /course."
}

/** Whether the course picker should open by itself: only when there is a real choice and memory was read. */
export function needsCourseChoice(input: {
  enabled: boolean
  signedIn: boolean
  started: boolean
  bound: boolean
  loaded: boolean
  consulted: boolean
  startable: number
}) {
  if (!input.enabled || !input.signedIn) return false
  if (input.started || input.bound) return false
  if (!input.loaded || !input.consulted) return false
  return input.startable > 1
}
