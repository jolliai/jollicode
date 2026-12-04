import { describe, expect, test } from "bun:test"
import type { Jolli } from "@opencode/schema/jolli"
import { createRoot, createSignal } from "solid-js"
import { createStore, produce } from "solid-js/store"
import {
  createCourseStore,
  needsCourseChoice,
  submissionBlocker,
  type Clock,
  type CourseBinding,
  type RememberedCourses,
} from "../../src/feature-plugins/jolli/course-store"

const NOW = Date.parse("2026-10-13T12:00:00.000Z")

const course = (
  id: string,
  entryState: Jolli.CourseEntryState = "open",
  assistantIds: string[] = [],
): Jolli.Course => ({
  id,
  code: `CS ${id}`,
  title: `Course ${id}`,
  kind: "code",
  accent: 1,
  assistantIds,
  status: "published",
  entryState,
  endsOn: null,
})

const assistant = (
  id: string,
  courseId: string,
  isDefault = false,
  window: Partial<Pick<Jolli.Assistant, "startsAt" | "endsAt">> = {},
): Jolli.Assistant => ({
  id,
  courseId,
  name: `Assistant ${id}`,
  kind: "code",
  blurb: "",
  icon: "Sparkles",
  accent: 1,
  ...(isDefault ? { isDefault: true } : {}),
  instructions: "",
  allowedModelIds: [],
  guardrails: { neverGiveDirectAnswers: false, restrictToMaterials: false, showCitations: false, weeklyTokenCap: 0 },
  coaching: { coachTheQuestion: true, coachTheProcess: true, coachTheModelChoice: true, instructions: "" },
  skills: [],
  status: "live",
  ...window,
})

const catalog = (input: Partial<Jolli.Catalog> = {}): Jolli.Catalog => ({
  status: "ok",
  courses: [course("101", "open", ["1", "2"]), course("303", "open", ["3"])],
  assistants: [assistant("1", "101", true), assistant("2", "101"), assistant("3", "303", true)],
  modelTiers: {},
  account: "student-a",
  ...input,
})

function manualClock(start = NOW) {
  let now = start
  const timers = new Set<{ at: number; run: () => void }>()
  const clock: Clock = {
    now: () => now,
    schedule(callback, delay) {
      const timer = { at: now + delay, run: callback }
      timers.add(timer)
      return () => timers.delete(timer)
    },
  }
  return {
    clock,
    advance(ms: number) {
      now += ms
      ;[...timers].filter((timer) => timer.at <= now).forEach((timer) => (timers.delete(timer), timer.run()))
    },
  }
}

// A macrotask lets every pending load and the effects it wakes finish, however many hops they take.
async function settle() {
  await Bun.sleep(0)
}

function setup(options: {
  answers?: Array<Jolli.Catalog | Error | Promise<Jolli.Catalog>>
  remembered?: RememberedCourses
  signedIn?: boolean
  enabled?: boolean
  clock?: Clock
}) {
  const answers = [...(options.answers ?? [catalog()])]
  const loads: boolean[] = []
  const [signedIn, setSignedIn] = createSignal(options.signedIn ?? true)
  const [enabled, setEnabled] = createSignal(options.enabled ?? true)
  const [session, setSession] = createSignal<{ id: string; binding?: CourseBinding }>()
  const [memory, setMemory] = createStore<RememberedCourses>(options.remembered ?? { accounts: {} })
  const remembered = [memory, (mutation: (draft: RememberedCourses) => void) => setMemory(produce(mutation))] as const
  let dispose = () => {}
  const store = createRoot((done) => {
    dispose = done
    return createCourseStore({
      load: async (fresh) => {
        loads.push(fresh)
        const answer = answers.length > 1 ? answers.shift() : answers[0]
        if (answer instanceof Error) throw answer
        return await answer!
      },
      enabled,
      signedIn,
      session,
      remembered,
      clock: options.clock ?? manualClock().clock,
    })
  })
  return { store, loads, memory, answers, setSignedIn, setEnabled, setSession, [Symbol.dispose]: () => dispose() }
}

describe("submissionBlocker", () => {
  const base = {
    enabled: true,
    signedIn: true,
    started: false,
    bound: false,
    loaded: true,
    unreachable: false,
    courses: 2,
    startable: 2,
    noOpenAssistants: false,
  }

  test("says nothing while course sessions are off", () => {
    expect(submissionBlocker({ ...base, enabled: false, signedIn: false, loaded: false, courses: 0 })).toBeUndefined()
  })

  test("demands a course before the first prompt of a new session, and lets a bound draft through", () => {
    expect(submissionBlocker(base)).toBe("Choose a course before you start — press /course.")
    expect(submissionBlocker({ ...base, bound: true })).toBeUndefined()
  })

  test("a session that already started is never blocked for its course", () => {
    expect(submissionBlocker({ ...base, started: true, loaded: false, courses: 0 })).toBeUndefined()
  })

  test("tells waiting, having none, nothing startable and nothing open apart", () => {
    expect(submissionBlocker({ ...base, loaded: false, courses: 0, startable: 0 })).toBe(
      "Still loading your courses — try again in a moment.",
    )
    expect(submissionBlocker({ ...base, courses: 0, startable: 0 })).toBe(
      "No courses yet. Sign in with /login, or ask your instructor.",
    )
    // A signed-in student whose catalogue could not be read is not told to sign in.
    expect(submissionBlocker({ ...base, unreachable: true, courses: 0, startable: 0 })).toBe(
      "Can't reach Jolli for your courses — check your connection, then press /course.",
    )
    expect(submissionBlocker({ ...base, startable: 0 })).toBe(
      "None of your courses can be started yet — press /course to see why.",
    )
    expect(submissionBlocker({ ...base, startable: 0, noOpenAssistants: true })).toBe(
      "No assistants are open right now — try again later.",
    )
  })

  test("signed out outranks a session that already started", () => {
    expect(submissionBlocker({ ...base, signedIn: false, started: true, bound: true })).toBe(
      "Signed out. Press /login to sign in again.",
    )
  })
})

describe("needsCourseChoice", () => {
  const choice = {
    enabled: true,
    signedIn: true,
    started: false,
    bound: false,
    loaded: true,
    consulted: true,
    startable: 2,
  }

  test("opens the picker only for a real decision, once the remembered course was read", () => {
    expect(needsCourseChoice(choice)).toBe(true)
    expect(needsCourseChoice({ ...choice, startable: 1 })).toBe(false)
    expect(needsCourseChoice({ ...choice, consulted: false })).toBe(false)
    expect(needsCourseChoice({ ...choice, signedIn: false })).toBe(false)
    expect(needsCourseChoice({ ...choice, loaded: false })).toBe(false)
    expect(needsCourseChoice({ ...choice, bound: true })).toBe(false)
    expect(needsCourseChoice({ ...choice, started: true })).toBe(false)
    expect(needsCourseChoice({ ...choice, enabled: false })).toBe(false)
  })
})

describe("course store", () => {
  test("asks the first time, with nothing remembered and a real choice to make", async () => {
    using fixture = setup({})
    await settle()
    expect(fixture.store.draft.value()).toBeUndefined()
    expect(fixture.store.needsChoice()).toBe(true)
  })

  test("a course chosen once is restored on the next launch, unasked", async () => {
    using first = setup({})
    await settle()
    first.store.draft.setCourse("303")
    expect(first.memory.accounts["student-a"]).toEqual({ courseId: "303", assistantId: "3" })

    using second = setup({ remembered: JSON.parse(JSON.stringify(first.memory)) })
    await settle()
    expect(second.store.draft.value()).toEqual({ courseId: "303", assistantId: "3" })
    expect(second.store.needsChoice()).toBe(false)
  })

  test("the only startable course is chosen without asking", async () => {
    using fixture = setup({
      answers: [catalog({ courses: [course("303", "open", ["3"])], assistants: [assistant("3", "303", true)] })],
    })
    await settle()
    expect(fixture.store.draft.value()).toEqual({ courseId: "303", assistantId: "3" })
  })

  test("switching account drops the previous student's course, and a different student inherits nothing", async () => {
    using fixture = setup({
      answers: [catalog(), catalog({ account: "student-b" })],
      remembered: { accounts: { "student-a": { courseId: "303", assistantId: "3" } } },
    })
    await settle()
    expect(fixture.store.draft.value()?.courseId).toBe("303")
    fixture.store.refresh(false)
    await settle()
    expect(fixture.store.account()).toBe("student-b")
    expect(fixture.store.draft.value()).toBeUndefined()
    expect(fixture.store.needsChoice()).toBe(true)
  })

  test("signing out forgets the draft and signing back in as the same student restores it", async () => {
    using fixture = setup({ remembered: { accounts: { "student-a": { courseId: "303", assistantId: "3" } } } })
    await settle()
    fixture.setSignedIn(false)
    await settle()
    expect(fixture.store.draft.value()).toBeUndefined()
    expect(fixture.store.blocked()).toBe("Signed out. Press /login to sign in again.")
    fixture.setSignedIn(true)
    await settle()
    expect(fixture.store.draft.value()).toEqual({ courseId: "303", assistantId: "3" })
  })

  test("an open session's course becomes the draft for /new and is remembered", async () => {
    using fixture = setup({})
    await settle()
    fixture.setSession({ id: "ses_1", binding: { courseId: "101", assistantId: "2" } })
    expect(fixture.store.locked()).toBe(true)
    expect(fixture.store.course()?.id).toBe("101")
    fixture.setSession(undefined)
    expect(fixture.store.draft.value()).toEqual({ courseId: "101", assistantId: "2" })
    expect(fixture.memory.accounts["student-a"]).toEqual({ courseId: "101", assistantId: "2" })
  })

  test("a remembered course that can no longer be started sends the student back to the picker", async () => {
    using fixture = setup({
      answers: [
        catalog({
          courses: [course("101", "open", ["1", "2"]), course("303", "ended", ["3"]), course("404", "open", ["4"])],
          assistants: [
            assistant("1", "101", true),
            assistant("2", "101"),
            assistant("3", "303", true),
            assistant("4", "404", true),
          ],
        }),
      ],
      remembered: { accounts: { "student-a": { courseId: "303", assistantId: "3" } } },
    })
    await settle()
    expect(fixture.store.draft.value()).toBeUndefined()
    expect(fixture.store.needsChoice()).toBe(true)
  })

  test("remembers at most eight accounts, dropping the oldest", async () => {
    const accounts = Object.fromEntries(
      Array.from({ length: 8 }, (_, index) => [`old-${index}`, { courseId: "101", assistantId: "1" }]),
    )
    using fixture = setup({ remembered: { accounts } })
    await settle()
    fixture.store.draft.setCourse("303")
    expect(Object.keys(fixture.memory.accounts)).toHaveLength(8)
    expect(fixture.memory.accounts["old-0"]).toBeUndefined()
    expect(fixture.memory.accounts["student-a"]).toEqual({ courseId: "303", assistantId: "3" })
  })

  test("a draft whose assistant closes moves to an open one when the window ends", async () => {
    const time = manualClock()
    using fixture = setup({
      clock: time.clock,
      answers: [
        catalog({
          assistants: [
            assistant("1", "101", true, { endsAt: new Date(NOW + 60_000).toISOString() }),
            assistant("2", "101"),
            assistant("3", "303", true),
          ],
        }),
      ],
    })
    await settle()
    fixture.store.draft.setCourse("101")
    expect(fixture.store.draft.value()).toEqual({ courseId: "101", assistantId: "1" })
    time.advance(60_000)
    expect(fixture.store.draft.value()).toEqual({ courseId: "101", assistantId: "2" })
  })

  test("refreshing asks past the server's cache; a recheck right after does not ask again", async () => {
    using fixture = setup({})
    await settle()
    expect(fixture.loads).toEqual([false])
    fixture.store.refresh()
    await settle()
    expect(fixture.loads).toEqual([false, true])
    fixture.store.recheck()
    await settle()
    expect(fixture.loads).toEqual([false, true])
  })

  test("a refresh the gateway does not answer keeps the draft", async () => {
    using fixture = setup({ answers: [catalog(), catalog({ status: "unreachable", courses: [], assistants: [] })] })
    await settle()
    fixture.store.draft.setCourse("303")
    fixture.store.refresh()
    await settle()
    expect(fixture.store.unreachable()).toBe(true)
    expect(fixture.store.draft.value()).toEqual({ courseId: "303", assistantId: "3" })
  })

  test("a failed read is reported as unreachable rather than as no courses", async () => {
    using fixture = setup({ answers: [new Error("offline")] })
    await settle()
    expect(fixture.store.unreachable()).toBe(true)
    expect(fixture.store.noCourses()).toBe(false)
  })

  test("nothing is fetched or demanded while course sessions are off", async () => {
    using fixture = setup({ enabled: false })
    await settle()
    expect(fixture.loads).toEqual([])
    expect(fixture.store.blocked()).toBeUndefined()
    expect(fixture.store.needsChoice()).toBe(false)
  })

  test("only the latest answer lands, even when an older one arrives after it", async () => {
    const older = Promise.withResolvers<Jolli.Catalog>()
    using fixture = setup({ answers: [older.promise, catalog({ account: "student-b" })] })
    fixture.store.refresh()
    await settle()
    expect(fixture.loads).toEqual([false, true])
    expect(fixture.store.account()).toBe("student-b")
    older.resolve(catalog({ account: "student-a" }))
    await settle()
    expect(fixture.store.account()).toBe("student-b")
  })

  test("a refresh resolves once a load lands for it: answered, failed, superseded or switched off", async () => {
    const held = Promise.withResolvers<Jolli.Catalog>()
    // Fails fast instead of waiting out the test timeout when a refresh never settles.
    const within = (refresh: Promise<unknown>) =>
      Promise.race([
        refresh,
        Bun.sleep(1000).then(() => {
          throw new Error("the refresh never settled")
        }),
      ])
    using fixture = setup({
      answers: [catalog(), new Error("offline"), held.promise, catalog({ account: "student-b" })],
    })
    await settle()
    await within(fixture.store.refresh())
    expect(fixture.store.unreachable()).toBe(true)
    // The first refresh's load is superseded; both callers learn the outcome of the one that lands.
    const first = fixture.store.refresh()
    const second = fixture.store.refresh()
    await within(Promise.all([first, second]))
    expect(fixture.store.account()).toBe("student-b")
    held.resolve(catalog({ account: "student-a" }))
    await settle()
    expect(fixture.store.account()).toBe("student-b")
    // Switched off, nothing loads and the caller is not left waiting.
    fixture.setEnabled(false)
    await settle()
    const loads = fixture.loads.length
    await within(fixture.store.refresh())
    expect(fixture.loads).toHaveLength(loads)
  })
})
