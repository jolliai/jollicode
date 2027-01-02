// The vertical sidebar's Jolli sections, above the open tabs, as v1 drew them (`app-sidebar.tsx`): a tree of courses
// with each one's latest sessions, the assignments still to do, and the recent sessions with their search and filter.
import type { SessionInfo } from "@opencode/client/promise"
import { createKeyed, createLatest, type Plugin, type ServerRef } from "@opencode/plugin/gui"
import { Jolli } from "@opencode/schema/jolli"
import { Menu } from "@opencode/ui/menu"
import { createMemo, createSignal, For, onCleanup, Show, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { READ_TIMEOUT_MS, type CourseStore } from "./course-store"
import type definition from "./index"
import type { GroupChats } from "./group/chats"
import { adjacentConversation, sidebarConversations, type SidebarConversation } from "./group/sidebar-rows"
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

/** Shares the recent-list order with the titlebar even when the vertical sidebar is unmounted. */
export function createSidebarNavigation(props: {
  readonly ctx: Ctx
  readonly server: () => ServerRef
  readonly scope: CourseScope
  readonly groups: () => GroupChats | undefined
  readonly openGroup: (id: string) => void
}) {
  const ctx = props.ctx
  const [tick, setTick] = createSignal(0)
  const refresh = () => setTick((value) => value + 1)
  const open = (session: SessionInfo) => ctx.tabs.open({ server: props.server().id, id: session.id }, { focus: true })

  // Sessions change on events, often several at once; one read follows a burst.
  const pending = new Map<"timer", ReturnType<typeof setTimeout>>()

  // Keyed by the server's data controller, which a restarted server replaces. A subagent's session is never listed, so
  // its events (often many while it runs) read nothing again.
  createKeyed(
    () => props.server().data,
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
        ? await props
            .server()
            .client.experimental.jolli.session.list({ courseId, archived, limit: SESSION_LIMIT }, { signal: bounded })
        : await props
            .server()
            .client.session.list({ parentID: null, archived, limit: SESSION_LIMIT, order: "desc" }, { signal: bounded })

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

  const conversations = createMemo(() => {
    const course = props.scope.selected()
    const groups = status() === "archived" ? [] : (props.groups()?.rows() ?? [])

    return sidebarConversations(
      listed(),
      course ? groups.filter((chat) => chat.courseId === course) : groups,
      SESSION_LIMIT,
    )
  })

  const navigate = (offset: -1 | 1) => {
    const current = ctx.sessions.current()
    const group = props.groups()?.selected()

    const selected = group
      ? { kind: "group" as const, id: group }
      : current?.server.id === props.server().id
        ? { kind: "session" as const, id: current.id }
        : undefined

    const target = adjacentConversation(conversations(), selected, offset)

    if (!target) return

    if (target.kind === "group") return props.openGroup(target.chat.id)

    open(target.session)
  }

  return { server: props.server, tick, refresh, open, navigate, status, sessions, conversations }
}

export function JolliSidebar(props: {
  readonly ctx: Ctx
  readonly navigation: ReturnType<typeof createSidebarNavigation>
  readonly server: ServerRef
  readonly courses: CourseStore
  readonly scope: CourseScope
  readonly groups?: GroupChats
  readonly openGroup: (id: string) => void
  readonly startGroup: (courseID?: string) => void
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
  // Assignments live on the gateway: they are asked again on Refresh, a turn-in or a task start, never on session events,
  // and after a failed list once a plugin loads.
  const [asked, setAsked] = createSignal(0)
  // Course folders start open, as in v1; which ones were closed is scratch state, not stored.
  const [closed, setClosed] = createStore<Record<string, boolean>>({})

  const assignments = createLatest(
    () =>
      props.assignmentList &&
      courses.signedIn() &&
      courses.catalog.loaded &&
      `${courses.catalog.account}:${asked()}:${props.assignmentsVersion()}`,
    async (_, signal) => (await (props.assignmentList?.(signal) ?? [])).filter((item) => !item.turnedInAt),
  )

  const refreshAssignments = () => setAsked((value) => value + 1)

  // Core's Jolli plugin loads late on a cold location (AGENTS.md "Plugin Loading"), so the first list can fail while the
  // section, and its Refresh, stay hidden: ask again once a plugin loads. A list still in flight then may be answered
  // from before the load, so it is asked again too; the new ask drops the old one. Keyed by the server's data controller.
  createKeyed(
    () => props.server.data,
    (data) =>
      onCleanup(
        data.listen(({ details }) => {
          if (details.type !== "plugin.updated") return

          if (assignments.loading || assignments.error !== undefined) refreshAssignments()
        }),
      ),
  )

  const status = () => props.navigation.status()

  // The assignments' own Refresh shows only while some are left, so the courses' Refresh asks for them as well.
  const refreshCourses = () => {
    props.navigation.refresh()
    void courses.refresh()
    props.groups?.retry()
    refreshAssignments()
  }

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
              size="small"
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
                      courseLabel={courseLabel(course, group.label)}
                      open={!closed[course.id]}
                      toggle={() => setClosed(course.id, !closed[course.id])}
                      reveal={() => setClosed(course.id, false)}
                      tick={props.navigation.tick}
                      label={props.label}
                      newDraft={props.newDraft}
                      openSession={props.navigation.open}
                      groups={props.groups}
                      openGroup={props.openGroup}
                      startGroup={props.startGroup}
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
              size="small"
              label={ctx.t("sidebar.refresh")}
              onClick={refreshAssignments}
            />
          }
        >
          <div class="flex max-h-[min(30vh,16rem)] flex-col gap-1 overflow-y-auto">
            <For each={assignments.latest}>
              {(assignment) => (
                <Row
                  title={`${assignment.courseCode} · ${assignment.title}`}
                  onClick={() => props.assignments(assignment)}
                >
                  <span class="flex min-w-0 items-center gap-2">
                    <ctx.ui.Icon name="check" size="small" class="shrink-0 text-v2-icon-icon-muted" />
                    <span class="min-w-0 flex-1 truncate">{assignment.title}</span>
                    <Show when={assignment.dueAt}>
                      {(date) => (
                        <span class="shrink-0 text-v2-text-text-faint">
                          {ctx.t("assignments.due", {
                            date: new Date(date()).toLocaleDateString(ctx.locale.locale(), {
                              month: "short",
                              day: "numeric",
                            }),
                          })}
                        </span>
                      )}
                    </Show>
                  </span>
                </Row>
              )}
            </For>
          </div>
        </Section>
      </Show>
      <Section
        ctx={ctx}
        id="sessions"
        label={ctx.t("sidebar.recentSessions")}
        collapsible={false}
        actions={
          <>
            <ctx.ui.IconButton
              icon="magnifying-glass"
              size="small"
              label={ctx.t("sidebar.search")}
              onClick={props.search}
            />
            {/* One group per dimension, each naming what is applied, as in v1. The course group writes the same filter
                the course tree does. */}
            <Menu gutter={4} modal={false} placement="bottom-end">
              <Menu.Trigger
                as="button"
                type="button"
                aria-label={ctx.t("sidebar.filter")}
                data-selected={props.scope.selected() || status() !== "active" ? "" : undefined}
                class="flex size-5 shrink-0 items-center justify-center rounded-[4px] text-v2-icon-icon-muted hover:bg-v2-overlay-simple-overlay-hover data-[selected]:text-v2-icon-icon-base"
              >
                <ctx.ui.Icon name="outline-sliders" />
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
                      <For each={courses.listedGroups()}>
                        {(group) => (
                          <For each={group.rows}>
                            {(course) => (
                              <Menu.RadioItem value={course.id}>{courseLabel(course, group.label)}</Menu.RadioItem>
                            )}
                          </For>
                        )}
                      </For>
                    </Menu.RadioGroup>
                  </Menu.Group>
                </Menu.Content>
              </Menu.Portal>
            </Menu>
            <Show when={props.groups?.enabledCourses().length}>
              <ctx.ui.IconButton
                icon="bubble-5"
                size="small"
                label={ctx.t("groupChat.create")}
                onClick={() => props.startGroup(props.scope.selected())}
              />
            </Show>
            <ctx.ui.IconButton
              icon="edit"
              size="small"
              label={ctx.t("sidebar.newSessionPlain")}
              onClick={props.newSession}
            />
          </>
        }
      >
        <For
          each={props.navigation.conversations()}
          fallback={
            <Show
              when={props.navigation.sessions.error}
              fallback={
                <p class="flex h-7 items-center ps-7 pe-2 text-13 text-v2-text-text-tertiary">
                  {props.navigation.sessions.loading ? "" : ctx.t("sidebar.empty")}
                </p>
              }
            >
              <div class="flex flex-wrap items-center gap-1 px-2 text-12 text-v2-text-text-tertiary">
                {/* A server older than this app has no course query; restarting replaces it with the bundled one. */}
                <p>{props.scope.selected() ? ctx.t("sidebar.sessionsFailed") : ctx.t("sidebar.sessionsFailedAll")}</p>
                <ctx.ui.Button size="small" variant="ghost-muted" onClick={props.navigation.refresh}>
                  {ctx.t("course.checkAgain")}
                </ctx.ui.Button>
              </div>
            </Show>
          }
        >
          {(row) => (
            <ConversationRow
              ctx={ctx}
              row={row}
              groups={props.groups}
              label={props.label}
              openSession={props.navigation.open}
              openGroup={props.openGroup}
            />
          )}
        </For>
      </Section>
    </div>
  )
}

function courseLabel(course: Jolli.Course, org?: string) {
  return org ? `${course.code} · ${org}` : course.code
}

/** One course in the tree: its colour, its code, and when open, its latest sessions. */
function CourseFolder(props: {
  readonly ctx: Ctx
  readonly server: ServerRef
  readonly courses: CourseStore
  readonly scope: CourseScope
  readonly groups?: GroupChats
  readonly openGroup: (id: string) => void
  readonly startGroup: (courseID?: string) => void
  readonly course: Jolli.Course
  readonly courseLabel: string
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

  const conversations = createMemo(() =>
    sidebarConversations(
      sessions.latest ?? [],
      (props.groups?.rows() ?? []).filter((chat) => chat.courseId === props.course.id),
      COURSE_SESSION_LIMIT,
    ),
  )

  return (
    <div class="flex min-w-0 flex-col">
      <div class="group flex h-7 items-center gap-0.5 rounded-md px-1 text-13">
        {/* A sibling of the row, not inside it, so opening the folder never also moves the filter. */}
        <button
          type="button"
          aria-expanded={props.open}
          aria-label={props.courseLabel}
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
          aria-label={props.courseLabel}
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
        <Show when={props.groups?.enabledCourses().some((course) => course.id === props.course.id)}>
          <ctx.ui.IconButton
            icon="bubble-5"
            size="small"
            label={ctx.t("groupChat.createInCourse", { course: props.courseLabel })}
            onClick={() => props.startGroup(props.course.id)}
          />
        </Show>
        {/* A course waiting for an assistant to open says so instead of offering a session it refuses. */}
        <Show
          when={props.courses.startable(props.course.id)}
          fallback={<span class="shrink-0 pe-1 text-12 text-v2-text-text-tertiary">{ctx.t("sidebar.notReady")}</span>}
        >
          <ctx.ui.IconButton
            icon="plus"
            size="small"
            label={ctx.t("sidebar.newSession", { code: props.courseLabel })}
            onClick={() => props.newDraft(props.course.id)}
          />
        </Show>
      </div>
      <Show when={props.open}>
        <div class="flex min-w-0 flex-col ps-6">
          <For
            each={conversations()}
            fallback={
              <p class="flex h-7 items-center px-1.5 text-13 text-v2-text-text-tertiary">
                {sessions.loading ? "" : ctx.t("sidebar.empty")}
              </p>
            }
          >
            {(row) => (
              <ConversationRow
                ctx={ctx}
                row={row}
                groups={props.groups}
                label={props.label}
                openSession={props.openSession}
                openGroup={props.openGroup}
              />
            )}
          </For>
        </div>
      </Show>
    </div>
  )
}

function ConversationRow(props: {
  readonly ctx: Ctx
  readonly row: SidebarConversation
  readonly groups?: GroupChats
  readonly label: (session: SessionInfo) => string
  readonly openSession: (session: SessionInfo) => void
  readonly openGroup: (id: string) => void
}) {
  const row = props.row

  if (row.kind === "session")
    return <Row onClick={() => props.openSession(row.session)}>{props.label(row.session)}</Row>

  return (
    <Row selected={props.groups?.selected() === row.chat.id} onClick={() => props.openGroup(row.chat.id)}>
      <span class="flex min-w-0 items-center gap-1.5">
        <props.ctx.ui.Icon name="bubble-5" size="small" />
        <span class="min-w-0 flex-1 truncate">{row.chat.title || props.ctx.t("groupChat.title")}</span>
        <Show when={row.chat.unreadCount > 0}>
          <span
            aria-label={props.ctx.t("groupChat.unread", { count: String(row.chat.unreadCount) })}
            class="text-12 text-v2-text-text-muted"
          >
            {row.chat.unreadCount}
          </span>
        </Show>
      </span>
    </Row>
  )
}

export function Section(props: {
  readonly ctx: Ctx
  readonly id: string
  readonly label: string
  readonly collapsible?: boolean
  readonly actions?: JSX.Element
  readonly children: JSX.Element
}) {
  const collapsed = () => props.collapsible !== false && !!props.ctx.stores.sidebar.value.collapsed[props.id]

  return (
    <section data-slot="jolli-sidebar-section" aria-label={props.label} class="flex min-w-0 flex-col gap-1">
      <div class="flex h-7 min-w-0 shrink-0 items-center gap-1 ps-1.5 pe-1">
        <Show
          when={props.collapsible !== false}
          fallback={<div class="text-13 text-v2-text-text-muted [font-weight:530]">{props.label}</div>}
        >
          <button
            type="button"
            aria-expanded={!collapsed()}
            class="-ms-1 flex h-6 min-w-0 cursor-default items-center gap-0.5 rounded-[4px] ps-0.5 pe-1 text-start text-13 text-v2-text-text-muted [font-weight:530] hover:bg-v2-overlay-simple-overlay-hover hover:text-v2-text-text-base focus-visible:bg-v2-overlay-simple-overlay-hover focus-visible:outline-none"
            onClick={() => props.ctx.stores.sidebar.update((draft) => void (draft.collapsed[props.id] = !collapsed()))}
          >
            <span
              class="flex shrink-0 text-v2-icon-icon-muted transition-transform duration-150"
              style={{ transform: `rotate(${collapsed() ? -90 : 0}deg)` }}
            >
              <props.ctx.ui.Icon name="chevron-down" size="small" />
            </span>
            <span class="min-w-0 truncate">{props.label}</span>
          </button>
        </Show>
        <div class="flex-1" />
        {props.actions}
      </div>
      <Show when={!collapsed()}>{props.children}</Show>
    </section>
  )
}

export function Row(props: {
  readonly selected?: boolean
  readonly title?: string
  readonly onClick: () => void
  readonly trailing?: JSX.Element
  readonly children: JSX.Element
}) {
  return (
    <div
      class="group flex h-7 items-center gap-1 rounded-md px-1.5 text-13 hover:bg-v2-overlay-simple-overlay-hover"
      classList={{ "bg-v2-overlay-simple-overlay-hover": props.selected }}
    >
      <button
        type="button"
        title={props.title}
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
