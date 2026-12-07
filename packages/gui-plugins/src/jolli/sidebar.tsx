// The vertical sidebar's Jolli sections, above the open tabs, as v1 drew them (`app-sidebar.tsx`): a tree of courses
// with each one's latest sessions, the assignments still to do, and the recent sessions with their search and filter.
import type { SessionInfo } from "@opencode/client/promise"
import { createKeyed, createLatest, type Plugin, type ServerRef } from "@opencode/plugin/gui"
import { Jolli } from "@opencode/schema/jolli"
import { Menu } from "@opencode/ui/menu"
import { createSignal, For, onCleanup, Show, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { READ_TIMEOUT_MS, type CourseStore } from "./course-store"
import type definition from "./index"
import type { CourseScope } from "./scope"

type Ctx = Parameters<Plugin.Setup<typeof definition>>[0]

/** Which sessions the recent list shows. */
export type SessionStatus = "active" | "archived" | "all"

// The events after which a session list may read differently.
const SESSION_EVENTS = [
  "session.created",
  "session.deleted",
  "session.archived",
  "session.renamed",
  "session.metadata.updated",
  "session.inbox.delivered",
] as const

const SESSION_LIMIT = 30

// A course's folder lists its latest sessions only; the recent list and Home hold the rest, as in v1.
const COURSE_SESSION_LIMIT = 5

const STATUSES: readonly SessionStatus[] = ["active", "archived", "all"]

// v1's course colours (`--dataviz-cat-1…5`), light and dark: a course keeps its colour wherever it shows.
const ACCENTS: Record<Jolli.Accent, string> = {
  1: "light-dark(#3f85f5, #6ba5f8)",
  2: "light-dark(#57419d, #7563d9)",
  3: "light-dark(#ef9c0b, #ffc634)",
  4: "light-dark(#1b7569, #3ce1d9)",
  5: "light-dark(#da539a, #ea629c)",
}

export function JolliSidebar(props: {
  readonly ctx: Ctx
  readonly server: ServerRef
  readonly courses: CourseStore
  readonly scope: CourseScope
  /** The assignments still to do, read over the local interactive channel; undefined without one. */
  readonly assignmentList:
    | ((signal: AbortSignal) => Promise<readonly (typeof Jolli.CourseAssignmentChoice.Type)[]>)
    | undefined
  /** Opens a draft that starts in the course. */
  readonly newDraft: (courseId: string) => void
  /** Opens a new draft, in the filtered course when there is one. */
  readonly newSession: () => void
  /** Opens the app's session search. */
  readonly search: () => void
  /** A session's title as the sidebar shows it: its course code first. */
  readonly label: (session: SessionInfo) => string
  /** Bumped when an assignment was turned in or a task started. */
  readonly assignmentsVersion: () => number
  /** Opens the assignments, at the assignment a row names. */
  readonly assignments: (assignment?: { readonly courseId: string; readonly id: string }) => void
}) {
  const ctx = props.ctx
  const courses = props.courses
  const [tick, setTick] = createSignal(0)
  // Assignments live on the gateway: they are asked again on Refresh, a turn-in or a task start, never on session events.
  const [asked, setAsked] = createSignal(0)
  // Course folders start open, as in v1; which ones were closed is scratch state, not stored.
  const [closed, setClosed] = createStore<Record<string, boolean>>({})

  // Sessions change on events, often several at once; one read follows a burst.
  const pending = new Map<"timer", ReturnType<typeof setTimeout>>()

  // Keyed by the server's data controller, which a restarted server replaces. A subagent's session is never listed, so
  // its events (often many while it runs) read nothing again.
  createKeyed(
    () => props.server.data,
    (data) =>
      SESSION_EVENTS.forEach((type) =>
        onCleanup(
          data.on(type, (event) => {
            if (data.session.get(event.data.sessionID)?.parentID) return
            clearTimeout(pending.get("timer"))
            pending.set(
              "timer",
              setTimeout(() => setTick((value) => value + 1), 500),
            )
          }),
        ),
      ),
  )
  onCleanup(() => clearTimeout(pending.get("timer")))

  const assignments = createLatest(
    () =>
      props.assignmentList &&
      courses.signedIn() &&
      courses.catalog.loaded &&
      `${courses.catalog.account}:${asked()}:${props.assignmentsVersion()}`,
    async (_, signal) => (await (props.assignmentList?.(signal) ?? [])).filter((item) => !item.turnedInAt),
  )

  const status = () => ctx.stores.sidebar.value.status

  // The `archived` filter a status asks the server for; `all` asks for both.
  const archivedOf = (value: SessionStatus) => (value === "all" ? undefined : value === "archived")

  const sessions = createLatest(
    () => JSON.stringify([props.scope.selected(), status(), tick()]),
    async (_, signal) => {
      const bounded = AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_MS)])
      const courseId = props.scope.selected()
      const current = status()
      const archived = archivedOf(current)

      const list = courseId
        ? await props.server.client.experimental.jolli.session.list(
            { courseId, archived, limit: SESSION_LIMIT },
            { signal: bounded },
          )
        : await props.server.client.session.list(
            { parentID: null, archived, limit: SESSION_LIMIT, order: "desc" },
            { signal: bounded },
          )

      // Tagged with what it lists, so a list read for another course or filter never shows under this one's heading.
      return { courseId, status: current, data: list.data }
    },
  )

  // The list for the course and filter shown now; none while it loads or after its read failed.
  const listed = () => {
    const latest = sessions.latest

    if (!latest || sessions.error || latest.courseId !== props.scope.selected()) return []

    return latest.status === status() ? latest.data : []
  }

  const refreshCourses = () => {
    setTick((value) => value + 1)
    void courses.refresh()
  }

  const refreshAssignments = () => setAsked((value) => value + 1)

  const open = (session: SessionInfo) => ctx.tabs.open({ server: props.server.id, id: session.id }, { focus: true })

  const statusLabel = (value: SessionStatus) => {
    if (value === "all") return ctx.t("sidebar.filter.all")

    return value === "active" ? ctx.t("sidebar.active") : ctx.t("sidebar.archived")
  }

  return (
    <div data-slot="jolli-sidebar" class="flex flex-col gap-2 pb-2">
      {/* As in v1, no empty heading: a student with no course sees no Courses section. */}
      <Show when={courses.listedGroups().length > 0}>
        <Section
          ctx={ctx}
          id="courses"
          label={ctx.t("sidebar.courses")}
          actions={
            <ctx.ui.IconButton
              icon="outline-rotate-clockwise"
              label={ctx.t("sidebar.refreshCourses")}
              onClick={refreshCourses}
            />
          }
        >
          <For each={courses.listedGroups()}>
            {(group) => (
              <>
                <Show when={group.label}>
                  <p class="truncate px-2 pt-1 text-12 text-v2-text-text-tertiary">{group.label}</p>
                </Show>
                <For each={group.rows}>
                  {(course) => (
                    <CourseFolder
                      ctx={ctx}
                      server={props.server}
                      courses={courses}
                      scope={props.scope}
                      course={course}
                      open={!closed[course.id]}
                      toggle={() => setClosed(course.id, !closed[course.id])}
                      reveal={() => setClosed(course.id, false)}
                      tick={tick}
                      label={props.label}
                      newDraft={props.newDraft}
                      openSession={open}
                    />
                  )}
                </For>
              </>
            )}
          </For>
        </Section>
      </Show>
      {/* Most weeks a student has nothing to hand in; the section shows only while something is left. */}
      <Show when={props.assignmentList && (assignments.latest?.length ?? 0) > 0}>
        <Section
          ctx={ctx}
          id="assignments"
          label={ctx.t("sidebar.assignments")}
          actions={
            <ctx.ui.IconButton
              icon="outline-rotate-clockwise"
              label={ctx.t("sidebar.refresh")}
              onClick={refreshAssignments}
            />
          }
        >
          <For each={assignments.latest}>
            {(assignment) => (
              <Row onClick={() => props.assignments(assignment)}>
                {assignment.courseCode} · {assignment.title} ({assignment.tasksHandedIn}/{assignment.tasksTotal})
              </Row>
            )}
          </For>
        </Section>
      </Show>
      <Section
        ctx={ctx}
        id="sessions"
        label={ctx.t("sidebar.recentSessions")}
        actions={
          <>
            <ctx.ui.IconButton icon="magnifying-glass" label={ctx.t("sidebar.search")} onClick={props.search} />
            {/* One group per dimension, each naming what is applied, as in v1. The course group writes the same filter
                the course tree does. */}
            <Menu gutter={4} modal={false} placement="bottom-end">
              <Menu.Trigger
                as="button"
                type="button"
                aria-label={ctx.t("sidebar.filter")}
                data-selected={props.scope.selected() || status() !== "active" ? "" : undefined}
                class="flex size-6 shrink-0 items-center justify-center rounded-md text-v2-icon-icon-muted hover:bg-v2-overlay-simple-overlay-hover data-[selected]:text-v2-icon-icon-base"
              >
                <ctx.ui.Icon name="outline-sliders" size="small" />
              </Menu.Trigger>
              <Menu.Portal>
                <Menu.Content class="min-w-[200px]">
                  <Menu.Group>
                    <Menu.GroupLabel>{ctx.t("sidebar.filter.status")}</Menu.GroupLabel>
                    <Menu.RadioGroup
                      value={status()}
                      onChange={(value) => {
                        const next = STATUSES.find((item) => item === value)

                        if (next) ctx.stores.sidebar.update((draft) => void (draft.status = next))
                      }}
                    >
                      <For each={STATUSES}>
                        {(value) => <Menu.RadioItem value={value}>{statusLabel(value)}</Menu.RadioItem>}
                      </For>
                    </Menu.RadioGroup>
                  </Menu.Group>
                  <Menu.Separator />
                  <Menu.Group>
                    <Menu.GroupLabel>{ctx.t("sidebar.courses")}</Menu.GroupLabel>
                    <Menu.RadioGroup
                      value={props.scope.selected() ?? ""}
                      onChange={(value) => (value ? props.scope.select(value) : props.scope.clear())}
                    >
                      <Menu.RadioItem value="">{ctx.t("sidebar.filter.all")}</Menu.RadioItem>
                      <For each={courses.listedGroups().flatMap((group) => group.rows)}>
                        {(course) => <Menu.RadioItem value={course.id}>{course.code}</Menu.RadioItem>}
                      </For>
                    </Menu.RadioGroup>
                  </Menu.Group>
                </Menu.Content>
              </Menu.Portal>
            </Menu>
            <ctx.ui.IconButton icon="edit" label={ctx.t("sidebar.newSessionPlain")} onClick={props.newSession} />
          </>
        }
      >
        <For
          each={listed()}
          fallback={
            <Show
              when={sessions.error}
              fallback={
                <p class="px-2 text-12 text-v2-text-text-tertiary">{sessions.loading ? "" : ctx.t("sidebar.empty")}</p>
              }
            >
              <div class="flex flex-wrap items-center gap-1 px-2 text-12 text-v2-text-text-tertiary">
                {/* A server older than this app has no course query; restarting replaces it with the bundled one. */}
                <p>{props.scope.selected() ? ctx.t("sidebar.sessionsFailed") : ctx.t("sidebar.sessionsFailedAll")}</p>
                <ctx.ui.Button size="small" variant="ghost-muted" onClick={() => setTick((value) => value + 1)}>
                  {ctx.t("course.checkAgain")}
                </ctx.ui.Button>
              </div>
            </Show>
          }
        >
          {(session) => <Row onClick={() => open(session)}>{props.label(session)}</Row>}
        </For>
      </Section>
    </div>
  )
}

/** One course in the tree: its colour, its code, and when open, its latest sessions. */
function CourseFolder(props: {
  readonly ctx: Ctx
  readonly server: ServerRef
  readonly courses: CourseStore
  readonly scope: CourseScope
  readonly course: Jolli.Course
  readonly open: boolean
  readonly toggle: () => void
  readonly reveal: () => void
  readonly tick: () => number
  readonly label: (session: SessionInfo) => string
  readonly newDraft: (courseId: string) => void
  readonly openSession: (session: SessionInfo) => void
}) {
  const ctx = props.ctx
  const selected = () => props.scope.selected() === props.course.id

  // Read only while the folder is open, and again after session events.
  const sessions = createLatest(
    () => props.open && JSON.stringify([props.course.id, props.tick()]),
    async (_, signal) =>
      (
        await props.server.client.experimental.jolli.session.list(
          { courseId: props.course.id, archived: false, limit: COURSE_SESSION_LIMIT },
          { signal: AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_MS)]) },
        )
      ).data,
  )

  return (
    <div class="flex min-w-0 flex-col">
      <div class="group flex h-7 items-center gap-0.5 rounded-md px-1 text-13">
        {/* A sibling of the row, not inside it, so opening the folder never also moves the filter. */}
        <button
          type="button"
          aria-expanded={props.open}
          aria-label={props.course.code}
          class="flex size-5 shrink-0 items-center justify-center rounded-[4px] text-v2-icon-icon-muted hover:bg-v2-overlay-simple-overlay-hover"
          onClick={props.toggle}
        >
          <span
            class="flex transition-transform duration-150"
            style={{ transform: `rotate(${props.open ? 0 : -90}deg)` }}
          >
            <ctx.ui.Icon name="chevron-down" size="small" />
          </span>
        </button>
        <button
          type="button"
          aria-pressed={selected()}
          title={`${props.course.code} · ${props.course.title}`}
          class="flex h-7 min-w-0 flex-1 items-center gap-2 rounded-md px-1.5 text-start hover:bg-v2-overlay-simple-overlay-hover"
          classList={{ "bg-v2-overlay-simple-overlay-hover": selected() }}
          onClick={() => {
            // Clicking the selected course clears the filter; picking one opens its folder, as in v1.
            if (selected()) return props.scope.clear()
            props.scope.select(props.course.id)
            props.reveal()
          }}
        >
          <span
            aria-hidden="true"
            class="h-4 w-1 shrink-0 rounded-full"
            style={{ background: ACCENTS[props.course.accent] }}
          />
          <span class="min-w-0 flex-1 truncate">{props.course.code}</span>
        </button>
        {/* A course waiting for an assistant to open says so instead of offering a session it refuses. */}
        <Show
          when={props.courses.startable(props.course.id)}
          fallback={<span class="shrink-0 pe-1 text-12 text-v2-text-text-tertiary">{ctx.t("sidebar.notReady")}</span>}
        >
          <ctx.ui.IconButton
            icon="plus"
            label={ctx.t("sidebar.newSession", { code: props.course.code })}
            onClick={() => props.newDraft(props.course.id)}
          />
        </Show>
      </div>
      <Show when={props.open}>
        <div class="flex min-w-0 flex-col ps-6">
          <For
            each={sessions.latest}
            fallback={
              <p class="flex h-7 items-center px-1.5 text-13 text-v2-text-text-tertiary">
                {sessions.loading ? "" : ctx.t("sidebar.empty")}
              </p>
            }
          >
            {(session) => <Row onClick={() => props.openSession(session)}>{props.label(session)}</Row>}
          </For>
        </div>
      </Show>
    </div>
  )
}

export function Section(props: {
  readonly ctx: Ctx
  readonly id: string
  readonly label: string
  readonly actions?: JSX.Element
  readonly children: JSX.Element
}) {
  const collapsed = () => !!props.ctx.stores.sidebar.value.collapsed[props.id]

  return (
    <section data-slot="jolli-sidebar-section" class="flex flex-col">
      <div class="flex h-7 items-center gap-1 px-2">
        <button
          type="button"
          aria-expanded={!collapsed()}
          class="flex min-w-0 flex-1 items-center gap-1 truncate text-start text-13 font-medium text-v2-text-text-secondary"
          onClick={() => props.ctx.stores.sidebar.update((draft) => void (draft.collapsed[props.id] = !collapsed()))}
        >
          <span
            class="flex text-v2-icon-icon-muted transition-transform duration-150"
            style={{ transform: `rotate(${collapsed() ? -90 : 0}deg)` }}
          >
            <props.ctx.ui.Icon name="chevron-down" size="small" />
          </span>
          <span class="min-w-0 truncate">{props.label}</span>
        </button>
        {props.actions}
      </div>
      <Show when={!collapsed()}>{props.children}</Show>
    </section>
  )
}

export function Row(props: {
  readonly selected?: boolean
  readonly onClick: () => void
  readonly trailing?: JSX.Element
  readonly children: JSX.Element
}) {
  return (
    <div
      class="group flex h-7 items-center gap-1 rounded-md px-2 text-13 hover:bg-v2-overlay-simple-overlay-hover"
      classList={{ "bg-v2-overlay-simple-overlay-hover": props.selected }}
    >
      <button
        type="button"
        aria-pressed={props.selected}
        class="min-w-0 flex-1 truncate text-start"
        onClick={props.onClick}
      >
        {props.children}
      </button>
      {props.trailing}
    </div>
  )
}
