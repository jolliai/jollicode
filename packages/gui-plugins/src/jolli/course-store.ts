// The courses of the person signed in on the desktop's own server, and the course each draft starts in. Every
// decision about courses lives in `@opencode/jolli`; this holds the fetch, the drafts and the per-account memory.
import { isForbiddenError } from "@opencode/client"
import type { CourseBinding } from "@opencode/jolli/binding"
import { Lookup } from "@opencode/jolli/lookup"
import { createKeyed, type Persisted, type ServerRef } from "@opencode/plugin/gui"
import type { Jolli } from "@opencode/schema/jolli"
import { batch, createMemo, createSignal, onCleanup, untrack } from "solid-js"
import { createStore, produce } from "solid-js/store"
import { courseGate, type CatalogFacts } from "./gate"

export const JOLLI_INTEGRATION = "jolli"

export type Memory = {
  readonly accounts: readonly { readonly account: string; readonly courseId: string; readonly assistantId?: string }[]
}

// A shared lab machine sees a new student every hour; the cap keeps the stored list small.
const MAX_ACCOUNTS = 8

// The plugin cannot see a draft close, so it keeps the courses of the latest drafts only.
export const MAX_DRAFTS = 32

const ANONYMOUS = "anonymous"

const clock = {
  now: () => Date.now(),
  schedule: (callback: () => void, delay: number) => {
    const timer = setTimeout(callback, delay)

    return () => clearTimeout(timer)
  },
}

type Catalog = {
  courses: readonly Jolli.Course[]
  assistants: readonly Jolli.Assistant[]
  loaded: boolean
  status: CatalogFacts["status"]
  account: string | undefined
  viewer: Jolli.Catalog["viewer"]
  modelTiers: Jolli.Catalog["modelTiers"]
}

const EMPTY: Catalog = {
  courses: [],
  assistants: [],
  loaded: false,
  status: "unreachable",
  account: undefined,
  viewer: undefined,
  modelTiers: {},
}

/** How long one catalog read may take. */
const CATALOG_TIMEOUT_MS = 30_000

/**
 * How long a read the plugin shows may take: the share panel and button, the sidebar's sessions, an answer's sources.
 * A read that never answers fails, so the view shows its error and a retry instead of loading forever.
 */
export const READ_TIMEOUT_MS = 30_000

/** The catalog loads in flight: the latest asked, whether it bypasses the cache, who waits, and the sign-in it was for. */
type Loads = { asked: number; fresh: boolean; settled: (() => void)[]; signedIn?: boolean }

export function createCourseStore(input: {
  /** The desktop's own server, the only one course chats run on. */
  readonly server: () => ServerRef | undefined
  /** Jolli sign-in is on. Nothing is fetched while it is off. */
  readonly enabled: () => boolean
  readonly memory: Persisted<Memory, Memory>
  /** Aborts when the plugin unloads. */
  readonly signal: AbortSignal
}) {
  const [catalog, setCatalog] = createStore<Catalog>({ ...EMPTY })
  const [drafts, setDrafts] = createStore<{ bindings: Record<string, CourseBinding | undefined> }>({ bindings: {} })
  const [generation, setGeneration] = createSignal(0)
  const [now, setNow] = createSignal(new Date())
  const loads: Loads = { asked: 0, fresh: false, settled: [] }

  const connection = createMemo(() => {
    const integrations = input.server()?.data.location.integration.list()

    if (!integrations) return undefined

    const current = integrations.find((item) => item.id === JOLLI_INTEGRATION)?.connections[0]

    return current?.type === "credential" ? current.id : (current?.name ?? null)
  })

  const connectionKey = () => connection() ?? undefined
  const signedIn = () => connectionKey() !== undefined

  /** Loads the catalogue again; `fresh` bypasses the server's cache. Resolves once that load settles. */
  const refresh = (fresh = true) => {
    loads.fresh ||= fresh
    const done = new Promise<void>((resolve) => loads.settled.push(resolve))
    setGeneration((value) => value + 1)

    return done
  }

  // The integration list says who is signed in (the plugin syncs it with the flags, after the default location is
  // known); it changes on `integration.updated`, which also asks for courses again. Keyed by the server's data
  // controller: a restarted or re-authenticated server gets a new one under the same ref.
  createKeyed(
    () => input.server()?.data,
    (data) => {
      onCleanup(data.on("integration.updated", () => void refresh(false)))
    },
  )

  createKeyed(
    () => ({
      server: input.server(),
      data: input.server()?.data,
      enabled: input.enabled(),
      signedIn: signedIn(),
      generation: generation(),
    }),
    (key) => {
      const ask = ++loads.asked
      const fresh = loads.fresh
      loads.fresh = false
      const settle = () => loads.settled.splice(0).forEach((resolve) => resolve())

      if (!key.server || !key.enabled) {
        setCatalog({ ...EMPTY })
        settle()

        return
      }

      // An answer from before signing in or out belonged to that state; until the new one lands nothing is known. A
      // refresh keeps showing the last answer meanwhile.
      if (!untrack(() => catalog.loaded) || !key.signedIn || loads.signedIn !== key.signedIn)
        setCatalog("loaded", false)
      loads.signedIn = key.signedIn
      // A catalog that never answers reads as unreachable, so the gate offers "Check again" instead of loading forever.
      void key.server.client.experimental.jolli.course
        .list(fresh ? { fresh } : undefined, {
          signal: AbortSignal.any([input.signal, AbortSignal.timeout(CATALOG_TIMEOUT_MS)]),
        })
        .then(
          (answer) => {
            if (ask !== loads.asked || input.signal.aborted) return
            setCatalog({
              courses: answer.courses,
              assistants: answer.assistants,
              status: answer.status,
              account: answer.account,
              viewer: answer.viewer,
              modelTiers: answer.modelTiers,
              loaded: true,
            })
            setNow(new Date())
            settle()
          },
          (error) => {
            if (ask !== loads.asked || input.signal.aborted) return
            // Sign-in turned off on the server refuses the catalogue; that is not a connection problem.
            const disabled = isForbiddenError(error)

            // A refresh that fails keeps the catalogue it would have replaced, as it showed it meanwhile: one dropped
            // request must not take every draft's course away or put the app behind the "unreachable" screen. A first
            // load, one after signing in or out, and the server turning sign-in off still show.
            if (!disabled && catalog.loaded && catalog.status === "ok") return void settle()
            setCatalog({ ...EMPTY, loaded: true, status: disabled ? "disabled" : "unreachable" })
            settle()
          },
        )
    },
    {
      equals: (previous, next) =>
        previous.server === next.server &&
        previous.data === next.data &&
        previous.enabled === next.enabled &&
        previous.signedIn === next.signedIn &&
        previous.generation === next.generation,
    },
  )

  // Availability windows open and close on the clock, not on a fetch.
  createKeyed(
    () => Lookup.nextWindowBoundaryAt(catalog.assistants, now()),
    (due) => onCleanup(Lookup.watchBoundary(due, () => setNow(new Date()), clock)),
  )

  // A draft's course is kept per account: another account, or none, sees no course in it.
  const draftKey = (draftID: string) => JSON.stringify([signedIn() ? (catalog.account ?? ANONYMOUS) : "-", draftID])

  // Written last, so the oldest drafts go first once there are more than MAX_DRAFTS.
  const bindDraft = (key: string, binding: CourseBinding | undefined) =>
    setDrafts(
      produce((draft) => {
        delete draft.bindings[key]
        draft.bindings[key] = binding
        Object.keys(draft.bindings)
          .slice(0, -MAX_DRAFTS)
          .forEach((stale) => delete draft.bindings[stale])
      }),
    )

  const startable = createMemo(() =>
    catalog.courses.filter((course) => Lookup.canStartSession(catalog, course.id, now())),
  )

  const assistantsFor = (courseId: string | undefined) => {
    const course = Lookup.courseById(catalog, courseId)

    if (!course) return []

    return Lookup.startableAssistants(course, Lookup.assistantsForCourse(catalog, courseId), now())
  }

  const bindingFor = (courseId: string, assistantId?: string): CourseBinding | undefined => {
    const chosen = Lookup.pickAssistant(
      assistantsFor(courseId),
      assistantId ?? Lookup.defaultAssistantFor(catalog, courseId)?.id,
    )

    return chosen && { courseId, assistantId: chosen.id }
  }

  const accountKey = () => catalog.account ?? ANONYMOUS

  // Untracked: the memory is shared with other windows, and following it would move this window's drafts.
  const remember = (binding: CourseBinding | undefined) =>
    untrack(() => {
      if (!binding) return
      const account = accountKey()
      const existing = input.memory.value.accounts.find((item) => item.account === account)

      if (existing?.courseId === binding.courseId && existing.assistantId === binding.assistantId) return
      input.memory.update((draft) => {
        draft.accounts = [
          ...draft.accounts.filter((item) => item.account !== account),
          { account, courseId: binding.courseId, assistantId: binding.assistantId },
        ].slice(-MAX_ACCOUNTS)
      })
    })

  const remembered = () => {
    const last = untrack(() => input.memory.value.accounts.find((item) => item.account === accountKey()))
    const restored = last && bindingFor(last.courseId, last.assistantId)

    return restored && Lookup.canStartSession(catalog, restored.courseId, now()) ? restored : undefined
  }

  const facts = (): CatalogFacts => ({
    signedIn: signedIn(),
    loaded: catalog.loaded,
    status: catalog.status,
    courses: catalog.courses.length,
    startable: startable().length,
    noOpenAssistants: catalog.courses.some(
      (course) => Lookup.blockedReason(catalog, course, now()) === "no-open-assistants",
    ),
  })

  return {
    catalog,
    connection,
    connectionKey,
    signedIn,
    refresh,
    facts,
    gate: () => courseGate(facts()),
    courses: startable,
    assistantsFor,
    course: (courseId: string | undefined) => Lookup.courseById(catalog, courseId),
    assistant: (assistantId: string | undefined) => Lookup.assistantById(catalog, assistantId),
    groups: () => Lookup.orgGroups(startable()),
    /**
     * The sidebar's courses, as v1 listed them: those that can start, and those waiting only for an assistant to open,
     * so their sessions can still be filtered to. When none qualifies, every course.
     */
    listedGroups: () => {
      const listed = catalog.courses.filter((course) => {
        const reason = Lookup.blockedReason(catalog, course, now())

        return reason === undefined || reason === "no-open-assistants"
      })

      return Lookup.orgGroups(listed.length > 0 ? listed : catalog.courses)
    },
    /** Whether a draft can start in the course now. */
    startable: (courseId: string) => Lookup.canStartSession(catalog, courseId, now()),
    draft: {
      /**
       * The draft's course, or undefined while it has none. An assistant the draft can no longer start reads as the
       * course's default one, once the catalog says so.
       */
      binding: (draftID: string) => {
        const stored = drafts.bindings[draftKey(draftID)]

        if (!stored || !catalog.loaded || catalog.status !== "ok") return stored

        if (assistantsFor(stored.courseId).some((item) => item.id === stored.assistantId)) return stored

        return bindingFor(stored.courseId)
      },
      /** Picks the draft's course by itself: the one this account chose last, or the only one there is. */
      choose(draftID: string) {
        if (!signedIn() || !catalog.loaded || drafts.bindings[draftKey(draftID)]) return
        const next = remembered() ?? (startable().length === 1 ? bindingFor(startable()[0].id) : undefined)

        if (next) bindDraft(draftKey(draftID), next)
      },
      setCourse(draftID: string, courseId: string) {
        const next = bindingFor(courseId)

        batch(() => {
          bindDraft(draftKey(draftID), next)
          remember(next)
        })
      },
      setAssistant(draftID: string, assistantId: string) {
        const courseId =
          drafts.bindings[draftKey(draftID)]?.courseId ?? Lookup.assistantById(catalog, assistantId)?.courseId

        if (!courseId) return
        const next = bindingFor(courseId, assistantId)

        batch(() => {
          bindDraft(draftKey(draftID), next)
          remember(next)
        })
      },
      /**
       * Binds a draft opened for a course, as the sidebar's and Home's "+" do, with the course's default assistant. Not
       * remembered: only a course the person picks in a draft becomes the one later drafts start with.
       */
      bind(draftID: string, courseId: string) {
        bindDraft(draftKey(draftID), bindingFor(courseId))
      },
      forget(draftID: string) {
        const key = draftKey(draftID)

        setDrafts(produce((draft) => void delete draft.bindings[key]))
      },
    },
  }
}

export type CourseStore = ReturnType<typeof createCourseStore>
