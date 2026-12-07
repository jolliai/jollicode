// The Jolli built-in: sign-in, the course a draft starts in, the course rules of the composer, and the brief and
// opener of a course session. See specs/v2/jolli-app.md.
import type { SessionInfo } from "@opencode/client/promise"
import { courseBindingOf } from "@opencode/jolli/binding"
import { Lookup } from "@opencode/jolli/lookup"
import {
  Command,
  ComposerPill,
  MenuItem,
  createKeyed,
  createLatest,
  Panel,
  Slot,
  type Plugin,
  type SessionRef,
} from "@opencode/plugin/gui"
import {
  BuiltinComposerPolicy,
  BuiltinSessionLabel,
  BuiltinSidebar,
  BuiltinSessionScope,
  BuiltinSlot,
  builtinContext,
  onIdle,
  type BuiltinComposerTarget,
} from "@opencode/plugin/gui/builtin"
import { Jolli } from "@opencode/schema/jolli"
import { Brand } from "@opencode/util/brand"
import { displayLabel } from "@opencode/util/session-title-fallback"
import { uuid } from "@opencode/util/uuid"
import { Option, Schema } from "effect"
import { createSignal, lazy, onCleanup, Show, Suspense } from "solid-js"
import { createAccount } from "./account"
import { standingLabel } from "./task-copy"
import { readTaskHeading, TASK_POLL_MS, type CourseTaskInput } from "./task"
import { JolliMain } from "./contract"
import { createCourseStore, JOLLI_INTEGRATION } from "./course-store"
import { SignInCover, type CoverReason } from "./cover"
import { DraftCourse } from "./draft"
import { JolliSidebarFooter } from "./footer"
import { sendBlock } from "./gate"
import en from "./i18n/en"
import type definition from "./index"
import { HomeCourseHeader } from "./home-header"
import { createCourseScope } from "./scope"
import { createShares, ShareButton } from "./share"
import { JolliSidebar } from "./sidebar"
import { createStarts } from "./starts"
import type { StartFailure } from "./start-machine"

const setup: Plugin.Setup<typeof definition> = (ctx) => {
  const builtin = builtinContext(ctx)
  const main = ctx.use(JolliMain)

  // The views a course session opens on demand load apart from the app's startup, and compile while it idles.
  const AssignmentsDialog = lazy(() => import("./assignments"))
  const SharePanel = lazy(() => import("./share-panel"))
  const AnswerSources = lazy(() => import("./sources"))

  onCleanup(
    onIdle(() => {
      void AssignmentsDialog.preload()
      void SharePanel.preload()
      void AnswerSources.preload()
    }),
  )

  // The desktop's own server: course chats need its local interactive channel.
  const server = () =>
    ctx.servers
      .list()
      .map((id) => ctx.servers.get(id))
      .find((item) => item?.builtin)

  const enabled = () => !!server()?.data.location.flag("jolli_login")

  const sessions = (directory: string | undefined) =>
    !!directory && enabled() && !!server()?.data.location.flag("jolli_session", { directory })

  const trusted = () => {
    const local = server()

    return !!local && !!builtin.interactive(local.id)
  }

  // Where the person is working: the routed session's directory, or the most recent project. New drafts open there, and
  // a task starts there, as the app's assignments command did with the open session's location.
  const workDirectory = () => {
    const local = server()

    if (!local) return undefined
    const current = ctx.sessions.current()

    return (
      (current?.server.id === local.id ? current.location?.directory : undefined) ??
      local.data.project.list()[0]?.canonical
    )
  }

  const workLocation = () => {
    const directory = workDirectory()

    return directory ? { directory } : undefined
  }

  // Assignments are course sessions too: Core's course-task RPC answers only where `jolli_session` is on, and starts a
  // task's session where it is called.
  const assignmentsOn = () => enabled() && !!server()?.data.location.flag("jolli_session", workLocation())

  // The flags of the place tasks start in, as a draft's own directory has its flags read.
  createKeyed(
    () => {
      const local = server()
      const directory = workDirectory()

      return local?.connected && directory ? { data: local.data, directory } : undefined
    },
    (key) => void key.data.location.flags.sync({ directory: key.directory }).catch(() => undefined),
    { equals: (previous, next) => previous.data === next.data && previous.directory === next.directory },
  )

  // The sign-in flag and the integration list belong to the server's default location, which the data controller only
  // learns from `syncInfo`: until then it names it "", and what is synced under "" is never read again once the real
  // directory takes its place. A fresh service on first launch hit exactly that, so the sign-in screen and `/login`
  // stayed away until a reload. Synced once connected, after `syncInfo`, and again when the default location changes,
  // the connection returns, or a restarted server brings a new data controller.
  createKeyed(
    () => {
      const local = server()

      return local?.connected ? { data: local.data, directory: local.data.location.default().directory } : undefined
    },
    (key) =>
      void key.data.location
        .syncInfo()
        .then(() => {
          const location = key.data.location.default()

          return Promise.all([key.data.location.flags.sync(location), key.data.location.integration.sync(location)])
        })
        .catch(() => undefined),
    { equals: (previous, next) => previous.data === next.data && previous.directory === next.directory },
  )

  const courses = createCourseStore({ server, enabled, memory: ctx.stores.memory, signal: ctx.signal })

  const account = createAccount({
    ctx,
    server,
    courses,
    focus: () => {
      const live = main()

      if (live.status === "active") void live.value.focusWindow().catch(() => undefined)
    },
  })

  const refusal = (code: string | undefined) => {
    const key = Object.keys(en).find((item): item is keyof typeof en => item === `start.refused.${code}`)

    return ctx.t(key ?? "start.failed")
  }

  const failureTitle = (failure: StartFailure) => {
    if (failure.kind === "refused") return refusal(failure.code)

    if (failure.kind === "rejected" && failure.message) return failure.message

    return ctx.t("start.failed")
  }

  const starts = createStarts({
    server,
    courses,
    opened: (serverID, sessionID, draftID) => {
      ctx.tabs.open({ server: serverID, id: sessionID }, { focus: true })
      // The session replaces the draft it started from, as sending a prompt does.
      builtin.layout.closeDraft(draftID)
      courses.draft.forget(draftID)
    },
    notify: (failure) => ctx.toast.show({ variant: "error", title: failureTitle(failure) }),
    signal: ctx.signal,
  })

  const scope = createCourseScope({ ctx, server, courses })

  // The projects a course session can start in, most recent first.
  createKeyed(
    () => server()?.data,
    (data) => void data.project.sync().catch(() => undefined),
  )

  /** Opens a draft bound to the course, in the open session's directory or the most recent project. */
  const newDraft = (courseId: string) => {
    const local = server()

    if (!local) return
    const directory = workDirectory()

    if (!directory) return void ctx.toast.show({ title: ctx.t("sidebar.noProject") })

    const draftID = uuid()

    courses.draft.bind(draftID, courseId)
    builtin.layout.draft({ server: local.id, directory, prompt: "", draftID })
  }

  /** Opens a new draft where the person is working: in the filtered course, or one the draft picks by itself. */
  const newSession = () => {
    const courseId = scope.selected()

    if (courseId) return newDraft(courseId)
    const local = server()
    const directory = workDirectory()

    if (!local || !directory) return void ctx.toast.show({ title: ctx.t("sidebar.noProject") })
    builtin.layout.draft({ server: local.id, directory, prompt: "" })
  }

  // A root session's course code, which goes before its title wherever it is listed, as in v1.
  const courseCode = (session: SessionInfo) =>
    session.parentID ? undefined : courses.course(courseBindingOf(session)?.courseId)?.code

  const sessionLabel = (session: SessionInfo) => {
    const code = courseCode(session)
    const title = displayLabel(session)

    return code ? `${code} · ${title}` : title
  }

  ctx.add(BuiltinSessionLabel, {
    prefix: (serverID, session) => (serverID === server()?.id ? courseCode(session) : undefined),
  })

  // Bumped when an assignment was turned in or a task started, so lists of what is left read again.
  const [assignmentsVersion, setAssignmentsVersion] = createSignal(0)

  /**
   * The course-task RPC over a server's local interactive channel; undefined without one. Each call takes the channel
   * anew, so a dialog kept open over a server restart or a new sign-in calls the live one.
   */
  const courseTask = (serverID: string, location?: { readonly directory?: string }) =>
    builtin.interactive(serverID) &&
    ((method: Jolli.CourseTaskMethod, input: CourseTaskInput, signal?: AbortSignal) => {
      const channel = builtin.interactive(serverID)

      if (!channel) return Promise.reject(new Error(ctx.t("block.untrusted")))

      return channel.rpc
        .call({ rpcID: "jolli.course-task", method, input, location }, { signal })
        .then((answer) => answer.output)
    })

  /** Opens the course assignments, at one assignment when a sidebar row names it. */
  const openAssignments = (initial?: { readonly courseId: string; readonly id: string }) => {
    const local = server()
    // The task a person starts here opens where they are working; the dialog keeps that place while it is open.
    const call = local && courseTask(local.id, workLocation())

    if (!local || !call) return

    ctx.dialogs.open((dialog) => (
      <Suspense>
        <AssignmentsDialog
          dialog={dialog}
          call={call}
          initial={initial}
          open={(sessionID) => ctx.tabs.open({ server: local.id, id: sessionID }, { focus: true })}
          changed={() => setAssignmentsVersion((value) => value + 1)}
        />
      </Suspense>
    ))
  }

  ctx.add(Command, () => ({
    id: "assignments",
    title: ctx.t("command.assignments"),
    slash: { name: "assignments" },
    enabled: assignmentsOn() && trusted() && courses.signedIn(),
    run: () => openAssignments(),
  }))

  ctx.add(BuiltinSessionScope, {
    active: (serverID) => (serverID === server()?.id ? scope.selected() : undefined),
    load: async (input, options) => {
      // The course Home began reading, not the one selected now: a page never mixes two courses.
      const courseId = input.scope
      const local = server()

      if (!local) return { data: [] }

      // Home lists active sessions only; archived ones would take the page's rows and then be dropped.
      const page = await local.client.experimental.jolli.session.list(
        { courseId, archived: false, limit: input.limit, cursor: input.cursor },
        { signal: options.signal },
      )

      return { data: page.data, next: page.cursor.next ?? undefined }
    },
    matches: (_, session) => !session.parentID && courseBindingOf(session)?.courseId === scope.selected(),
    projectSelected: scope.clear,
  })

  // The sidebar's sections and footer show only for a signed-in student on the local server; the host keeps its own rows
  // and open tabs whenever they do not, so the sidebar is never empty (the web app, a remote server, sign-in off).
  const drawsSidebar = () => enabled() && trusted() && courses.signedIn()

  ctx.add(BuiltinSidebar, { active: drawsSidebar })

  ctx.add(BuiltinSlot, {
    at: "sidebar.section",
    render: () => (
      <Show when={drawsSidebar() && server()}>
        {(local) => (
          <JolliSidebar
            ctx={ctx}
            server={local()}
            courses={courses}
            scope={scope}
            assignmentList={(() => {
              const call = assignmentsOn() ? courseTask(local().id, workLocation()) : undefined

              return (
                call &&
                ((signal: AbortSignal) =>
                  call("list", {}, signal).then((output) => {
                    const decoded = decodeAssignments(output)

                    return Option.isSome(decoded) && "assignments" in decoded.value ? decoded.value.assignments : []
                  }))
              )
            })()}
            assignmentsVersion={assignmentsVersion}
            newDraft={newDraft}
            newSession={newSession}
            search={() => builtin.layout.command("sessions.search")}
            label={sessionLabel}
            assignments={openAssignments}
          />
        )}
      </Show>
    ),
  })

  ctx.add(BuiltinSlot, {
    at: "home.header",
    render: (input) => (
      <Show when={input.server === server()?.id}>
        <HomeCourseHeader ctx={ctx} courses={courses} scope={scope} newDraft={newDraft} />
      </Show>
    ),
  })

  // Whether a model belongs to the Jolli integration, as its provider says.
  const jolliModel = (directory: string | undefined, providerID: string) =>
    server()
      ?.data.location.provider.list(directory ? { directory } : undefined)
      ?.find((item) => item.id === providerID)?.integrationID === JOLLI_INTEGRATION

  const local = (target: BuiltinComposerTarget) => target.server === server()?.id

  // Whose settings a composer follows: a draft's new worktree follows the project it is made from until it exists.
  const settingsOf = (target: BuiltinComposerTarget) =>
    target.type === "draft" ? (target.directory ?? target.project) : target.directory

  const flagsRead = (directory: string) => !!server()?.data.location.flags.list({ directory })

  const bindingOf = (target: BuiltinComposerTarget) =>
    target.type === "draft"
      ? courses.draft.binding(target.draftID)
      : courseBindingOf(server()?.data.session.get(target.sessionID))

  ctx.add(BuiltinComposerPolicy, {
    metadata: (input) => {
      const binding = local(input.target) && courses.draft.binding(input.target.draftID)

      // A worktree the send just made has nothing read for it yet: the project it was made from stands for it.
      const directory =
        input.target.directory && flagsRead(input.target.directory) ? input.target.directory : input.target.project

      // Flags not read for either keep the course the person bound: Core still checks `jolli_session` on every course
      // request, and refuses one where it is off. A chat on a model outside the course is an ordinary one.
      if (!binding || (flagsRead(directory) && !sessions(directory)) || !jolliModel(directory, input.model.providerID))
        return undefined

      return { jolli: { courseId: binding.courseId, assistantId: binding.assistantId } }
    },
    blocked: (input) => {
      if (!local(input.target)) return undefined
      const binding = bindingOf(input.target)

      const reason = sendBlock({
        ...courses.facts(),
        target: input.target.type,
        sessions: sessions(settingsOf(input.target)),
        shell: input.mode === "shell",
        jolliModel: !!input.model && jolliModel(settingsOf(input.target), input.model.providerID),
        bound: !!binding,
        trusted: trusted(),
        starting: input.target.type === "draft" && starts.starting(input.target.draftID),
        opensConversation: !!courses.assistant(binding?.assistantId)?.opensConversation,
        newWorktree: input.target.type === "draft" && !input.target.directory,
      })

      return reason && ctx.t(reason)
    },
    allows: (input) => {
      const assistant = local(input.target) && courses.assistant(bindingOf(input.target)?.assistantId)

      if (!assistant || !jolliModel(settingsOf(input.target), input.model.providerID)) return true

      return Lookup.isModelAllowed(assistant.allowedModelIds, input.model.providerID, input.model.modelID)
    },
    preferred: (target) => {
      const assistant = local(target) && courses.assistant(courses.draft.binding(target.draftID)?.assistantId)
      const preferred = assistant ? Lookup.parseModelKey(assistant.modelId) : undefined

      if (!assistant || !preferred) return undefined

      return Lookup.isModelAllowed(assistant.allowedModelIds, preferred.providerID, preferred.modelID)
        ? preferred
        : undefined
    },
    // While signed out, `/connect` signs in as the title bar does, after the legacy-account preflight the host's dialog
    // skips. Once signed in it opens the host's provider dialog again.
    connect: () => (enabled() && trusted() && !courses.signedIn() ? account.signIn : undefined),
  })

  ctx.add(BuiltinSlot, {
    at: "draft.composer",
    render: (input) => (
      <Show when={input.server === server()?.id && server()}>
        {(local) => (
          <DraftCourse
            ctx={ctx}
            input={input}
            server={local()}
            courses={courses}
            sessions={sessions}
            trusted={trusted()}
            signIn={account.signIn}
            switchAccount={() => void account.signOut({ switching: true })}
            starting={() => starts.starting(input.draftID)}
            start={(directory) => starts.start(input.draftID, directory)}
          />
        )}
      </Show>
    ),
  })

  // Who can read a course session on Jolli, per account: answers read as another account never show.
  const shares = createShares()

  // Only a root course session has a conversation on Jolli to share; a subagent's session has none of its own.
  const courseSession = (session: SessionRef | undefined) => {
    const info = session && session.server.id === server()?.id ? session.server.data.session.get(session.id) : undefined

    return !!info && !info.parentID && courses.signedIn() && !!courseBindingOf(info)
  }

  const openShare = (session: SessionRef) => ctx.layout.open(`${ctx.id}:share`, session, { tab: "select" })

  // The host keeps the tabs `Panel.list` returns: one object each, whose title follows the language.
  const shareTabs = [
    {
      id: "share",
      get title() {
        return ctx.t("share.tab")
      },
    },
  ]

  const sourceTabs = [
    {
      id: "answers",
      get title() {
        return ctx.t("sources.tab")
      },
      pinned: true,
    },
  ]

  ctx.add(Panel, {
    id: "share",
    region: "side",
    list: (input) => (courseSession(input.session) && input.open.includes("share") ? shareTabs : []),
    render: (props) => (
      <Suspense>
        <SharePanel
          ctx={ctx}
          session={props.session}
          shares={shares}
          account={courses.catalog.account}
          courses={courses}
        />
      </Suspense>
    ),
  })

  ctx.add(MenuItem, (): MenuItem | undefined => {
    const session = ctx.sessions.current()

    if (!session || !courseSession(session)) return undefined

    return {
      menu: "session.panel",
      id: "share",
      title: ctx.t("share.tab"),
      opened: ctx.layout.state(`${ctx.id}:share`, session) !== "closed",
      run: () => openShare(session),
    }
  })

  ctx.add(Command, () => {
    const session = ctx.sessions.current()

    return {
      id: "share",
      title: ctx.t("command.share"),
      enabled: courseSession(session),
      run: () => void (session && openShare(session)),
    }
  })

  // A course session's brief and opening message, behind one button in its title row.
  ctx.add(Slot, {
    at: "session.header",
    render: (input) => {
      const binding = () =>
        input.session.server.id === server()?.id
          ? courseBindingOf(input.session.server.data.session.get(input.session.id))
          : undefined

      const show = async () => {
        const assistant = courses.assistant(binding()?.assistantId)

        const opened = await input.session.server.client.experimental.jolli.session
          .get({ sessionID: input.session.id })
          .catch(() => undefined)

        if (ctx.signal.aborted) return

        await ctx.dialogs.alert({
          title: assistant?.name ?? ctx.t("header.brief"),
          description: [
            assistant?.brief && `${ctx.t("header.brief")}: ${assistant.brief}`,
            opened?.opener && `${ctx.t("header.opener")}: ${opened.opener}`,
          ]
            .filter(Boolean)
            .join("\n\n"),
        })
      }

      return (
        <Show when={binding()}>
          <ctx.ui.Button size="small" variant="ghost-muted" onClick={() => void show()}>
            {ctx.t("header.brief")}
          </ctx.ui.Button>
          <Show when={courseSession(input.session)}>
            <ShareButton
              ctx={ctx}
              session={input.session}
              shares={shares}
              account={courses.catalog.account}
              open={() => openShare(input.session)}
            />
          </Show>
        </Show>
      )
    },
  })

  // As in v1, a session with no course says so above its composer, with the way to a new one: it cannot send.
  ctx.add(ComposerPill, {
    id: "noCourse",
    show: (input) => {
      const local = server()

      if (!local || input.session.server.id !== local.id || !courses.signedIn()) return undefined
      const info = local.data.session.get(input.session.id)

      if (!info || info.parentID || courseBindingOf(info) || !sessions(input.session.location?.directory))
        return undefined

      return {
        label: ctx.t("block.noCourse"),
        icon: "warning",
        tone: "warning",
        rows: [
          {
            id: "new",
            label: ctx.t("block.noCourse.new"),
            run: () => builtin.layout.draft({ server: local.id, directory: info.location.directory, prompt: "" }),
          },
        ],
      }
    },
  })

  ctx.add(ComposerPill, {
    id: "course",
    show: (input) => {
      if (input.session.server.id !== server()?.id) return undefined
      const binding = courseBindingOf(input.session.server.data.session.get(input.session.id))
      const course = courses.course(binding?.courseId)

      if (!binding || !course) return undefined

      return {
        label: `${course.code} · ${courses.assistant(binding.assistantId)?.name ?? ""}`.replace(/ · $/, ""),
        title: course.title,
      }
    },
  })

  // The routed course session's task and where it stands, read again when the session goes idle (a hand-in during
  // the run may have moved it) and every TASK_POLL_MS while it stays idle, so a teacher's change shows.
  const [poll, setPoll] = createSignal(0)
  // Sessions that said they are not tasks; one never becomes one.
  const notTasks = new Set<string>()

  // What is kept per session goes with the session's tab.
  createKeyed(
    () =>
      ctx.sessions
        .list()
        .map((session) => session.key)
        .join("\u0000"),
    () => {
      const open = new Set(ctx.sessions.list().map((session) => session.key))

      notTasks.forEach((key) => !open.has(key) && notTasks.delete(key))
      shares.prune(open)
    },
  )

  const taskSession = () => {
    const session = ctx.sessions.current()

    if (!session || session.server.id !== server()?.id || notTasks.has(session.key)) return undefined
    const binding = courseBindingOf(session.server.data.session.get(session.id))
    const call = binding && courseTask(session.server.id, session.location)

    return binding && call && { session, courseId: binding.courseId, call }
  }

  createKeyed(
    () => !!taskSession(),
    () => {
      const timer = setInterval(() => setPoll((value) => value + 1), TASK_POLL_MS)

      onCleanup(() => clearInterval(timer))
    },
  )

  const task = createLatest(
    () => {
      const current = taskSession()

      if (!current || current.session.server.data.session.status(current.session.id) !== "idle") return undefined

      return JSON.stringify([current.session.key, current.courseId, poll()])
    },
    async (_, signal) => {
      const current = taskSession()

      if (!current) return undefined

      const heading = await readTaskHeading({
        call: (method, input) => current.call(method, input, signal),
        sessionID: current.session.id,
        courseId: current.courseId,
      })

      if (heading === null) notTasks.add(current.session.key)

      return heading ? { key: current.session.key, heading } : undefined
    },
  )

  ctx.add(ComposerPill, {
    id: "task",
    show: (input) => {
      const current = task.latest

      if (!current || current.key !== input.session.key) return undefined
      const heading = current.heading
      const label = heading.standing ? `${standingLabel(ctx.t, heading.standing)} · ${heading.title}` : heading.title

      if (heading.access === "workable") return { label, run: () => openAssignments() }

      return {
        label,
        title: heading.access === "read-only" ? ctx.t("task.readOnly") : ctx.t("task.unavailable"),
        run: () => openAssignments(),
      }
    },
  })

  // Each answer's sources, in a tab of course sessions whose assistant shows them.
  ctx.add(Panel, {
    id: "sources",
    region: "side",
    list: (input) => {
      if (input.session.server.id !== server()?.id) return []
      const binding = courseBindingOf(input.session.server.data.session.get(input.session.id))

      // Core selects sources only for an assistant that shows them, so only a catalog that says this one does not
      // hides them; an assistant it no longer lists, or a catalog not read yet, still shows what was saved.
      if (!binding || courses.assistant(binding.assistantId)?.guardrails.showCitations === false) return []

      return sourceTabs
    },
    render: (props) => (
      <Suspense>
        <AnswerSources ctx={ctx} session={props.session} />
      </Suspense>
    ),
  })

  // The bottom of the sidebar: the projects, and who is signed in with the account's menu, as in v1.
  ctx.add(BuiltinSlot, {
    at: "sidebar.footer",
    render: () => (
      <Show when={drawsSidebar() && server()}>
        {(local) => (
          <JolliSidebarFooter
            ctx={ctx}
            courses={courses}
            projects={() => builtin.projects(local().id)}
            openProject={(directory) => builtin.layout.home({ server: local().id, directory })}
            addProject={() => ctx.layout.project(local().id, ctx.t("sidebar.addProject"))}
            settings={() => builtin.layout.command("settings.open")}
            help={() => ctx.system.openExternal(Brand.docsUrl)}
            signOut={() => void account.signOut({ switching: false })}
          />
        )}
      </Show>
    ),
  })

  ctx.add(Command, () => ({
    id: "signIn",
    title: ctx.t("command.signIn"),
    slash: { name: "login" },
    enabled: enabled() && trusted() && !courses.signedIn(),
    run: account.signIn,
  }))

  ctx.add(Command, () => ({
    id: "signOut",
    title: ctx.t("command.signOut"),
    slash: { name: "logout" },
    enabled: enabled() && courses.signedIn(),
    run: () => void account.signOut({ switching: false }),
  }))

  // As v1's Desktop did, the app waits behind a full-window screen until the person is signed in and has a course.
  // Nothing covers it before the server lists the Jolli integration, or while the courses are still loading, so a
  // signed-in start never flashes it.
  const cover = (): CoverReason | undefined => {
    if (!enabled() || !trusted()) return undefined

    if (
      !server()
        ?.data.location.integration.list()
        ?.some((item) => item.id === JOLLI_INTEGRATION)
    )
      return undefined

    if (!courses.signedIn()) return "signedOut"
    const gate = courses.gate()

    if (gate === "gate.unreachable") return "unreachable"

    return gate === "gate.noCourses" ? "noCourses" : undefined
  }

  ctx.add(Slot, {
    at: "window.bottom",
    render: () => (
      <Show when={cover()}>
        {(reason) => (
          <SignInCover
            ctx={ctx}
            reason={reason()}
            signingIn={account.signingIn()}
            signIn={account.signIn}
            cancel={account.cancel}
            recheck={() => courses.refresh()}
            switchAccount={() => void account.signOut({ switching: true })}
          />
        )}
      </Show>
    ),
  })
}

// The assignment list the course-task RPC answers: the assignments, or why it could not list them.
const decodeAssignments = Schema.decodeUnknownOption(
  Schema.Union([
    Schema.Struct({ assignments: Schema.Array(Jolli.CourseAssignmentChoice) }),
    Schema.Struct({ error: Schema.String }),
  ]),
)

export default setup
