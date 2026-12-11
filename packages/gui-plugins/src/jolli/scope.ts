// The course the sidebar and Home narrow their sessions to. Not stored, as in v1: a new window lists every session.
import { courseBindingOf } from "@opencode/jolli/binding"
import type { Plugin, ServerRef } from "@opencode/plugin/gui"
import { createMemo, createSignal } from "solid-js"
import type { CourseStore } from "./course-store"
import type definition from "./index"

type Ctx = Parameters<Plugin.Setup<typeof definition>>[0]

export function createCourseScope(input: {
  readonly ctx: Ctx
  readonly server: () => ServerRef | undefined
  readonly courses: CourseStore
}) {
  // The filter belongs to the account it was picked under: another account, or none, starts unfiltered.
  const account = () => (input.courses.signedIn() ? (input.courses.catalog.account ?? "-") : "signed-out")
  const [picked, setPicked] = createSignal<Picked>()

  // The course of the routed session, when it has one.
  const routed = () => {
    const session = input.ctx.sessions.current()

    if (!session || session.server.id !== input.server()?.id) return undefined

    return courseBindingOf(session.server.data.session.get(session.id))?.courseId
  }

  const state = createMemo<ScopeState>((previous) => foldScope(previous, picked(), routed()), {
    picked: undefined,
    routed: undefined,
    selected: undefined,
  })

  // Home and Recent Sessions ask for the current course for each row they filter.
  const selected = createMemo(() => {
    const current = state()

    return current.picked?.account === account() ? current.selected : undefined
  })

  const setSelected = (courseId: string | undefined) =>
    setPicked(courseId === undefined ? undefined : { account: account(), courseId })

  return {
    selected,
    /** Picks a course, or clears the filter when it is the course already picked. */
    toggle: (courseId: string) => setSelected(selected() === courseId ? undefined : courseId),
    /** Picks a course, as the session filter's course group does. */
    select: (courseId: string) => setSelected(courseId),
    clear: () => setSelected(undefined),
  }
}

/**
 * The filter, derived from what the person picked and what is routed, whichever changed last: a pick sets the filter,
 * and opening a session of another course moves a filter that is on to that course. No filter stays off, and a session
 * with no course leaves the filter as it is.
 */
export function foldScope(previous: ScopeState, pick: Picked | undefined, course: string | undefined): ScopeState {
  if (pick !== previous.picked) return { picked: pick, routed: course, selected: pick?.courseId }

  const moved = previous.selected !== undefined && course !== undefined && course !== previous.routed

  return { picked: pick, routed: course, selected: moved ? course : previous.selected }
}

export type Picked = { readonly account: string; readonly courseId: string }

export type ScopeState = {
  readonly picked: Picked | undefined
  readonly routed: string | undefined
  readonly selected: string | undefined
}

export type CourseScope = ReturnType<typeof createCourseScope>
