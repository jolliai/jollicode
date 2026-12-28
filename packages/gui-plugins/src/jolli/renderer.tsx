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
  usePanel,
  type Plugin,
  type ServerRef,
  type SessionRef,
} from "@opencode/plugin/gui"
import {
  BuiltinComposerPolicy,
  BuiltinSessionLabel,
  BuiltinSessionScope,
  BuiltinPage,
  BuiltinSidebar,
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
import { createMemo, createRoot, createSignal, For, lazy, onCleanup, Show, Suspense } from "solid-js"
import { createAccount } from "./account"
import { createActivityNotice } from "./activity-notice"
import type { AssignmentTarget } from "./assignments"
import { taskAccessLabel, taskLine } from "./task-copy"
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
import { createGroupShares } from "./share-to-group"
import { createSidebarNavigation, JolliSidebar } from "./sidebar"
import { createGroupFeedQueue } from "./group/feed"
import { createGroupChats, type GroupChats } from "./group/chats"
import { notesByPrompt } from "./coaching"
import { createStarts } from "./starts"
import type { StartFailure } from "./start-machine"
import { createAssignmentStarts } from "./assignment-starts"

const setup: Plugin.Setup<typeof definition> = (ctx) => {
  const builtin = builtinContext(ctx)
  const main = ctx.use(JolliMain)

  // The views a course session opens on demand load apart from the app's startup, and compile while it idles.
  const AssignmentsDialog = lazy(() => import("./assignments"))
  const SharePanel = lazy(() => import("./share-panel"))
  const AnswerSources = lazy(() => import("./sources"))
  const GroupWorkspace = lazy(() => import("./group/workspace"))
  const BriefDialog = lazy(() => import("./brief"))
  const groupFeed = createGroupFeedQueue()

  onCleanup(
    onIdle(() => {
      void AssignmentsDialog.preload()
      void SharePanel.preload()
      void AnswerSources.preload()
      void BriefDialog.preload()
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

  const remoteCourse = (connection: ServerRef | undefined, sessionID: string) =>
    !!connection && !connection.builtin && !!courseBindingOf(connection.data.session.get(sessionID))

  const remoteCourseActive = () => {
    const current = ctx.sessions.current()

    return !!current && remoteCourse(current.server, current.id)
  }

  // Where the person is working: the routed session's directory, or the most recent project. New drafts open there, and
  // a task starts there, as the app's assignments command did with the open session's location.
  const workDirectory = () => {
    const local = server()

    if (!local) return undefined
    const current = ctx.sessions.current()

    return (
      (current?.server.id === local.id ? current.location?.directory : undefined) ?? builtin.projects(local.id)[0]?.worktree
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
    opened: (draftID, sessionID) => {
      builtin.layout.completeDraft(draftID, sessionID)
      courses.draft.forget(draftID)
    },
    notify: (failure) => ctx.toast.show({ variant: "error", title: failureTitle(failure) }),
    signal: ctx.signal,
  })

  const scope = createCourseScope({ ctx, server, courses })

  // The school activity notice, checked beside course sessions; it never holds up a send.
  const activityNotice = createActivityNotice({ ctx, server, courses })

  // Keep the last confirmed account through reconnects. A known logout or replacement retires its draft composers.
  let previousConnection: string | undefined
  createKeyed(
    () => {
      const connection = courses.connection()

      return connection === undefined ? undefined : { connection }
    },
    ({ connection }) => {
      const retired = previousConnection && previousConnection !== connection
      previousConnection = connection ?? undefined

      if (!retired) return
      scope.clear()
      activityNotice.reset()
      const local = server()

      if (!local || !enabled()) return
      builtin.layout.resetDrafts(local.id, (directory) => {
        const flags = local.data.location.flags.list({ directory }) ?? local.data.location.flags.list()

        return flags?.jolli_session === true
      })
    },
    { equals: (previous, next) => previous.connection === next.connection },
  )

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
  const assignmentStarts = createAssignmentStarts(ctx.signal)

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

  /** Opens the course assignments, at one assignment when a sidebar row or task header names it. */
  const openAssignments = (initial?: AssignmentTarget) => {
    const local = server()
    // The task a person starts here opens where they are working; the dialog keeps that place while it is open.
    const location = workLocation()
    const call = local && courseTask(local.id, location)

    if (!local || !call) return

    ctx.dialogs.open((dialog) => (
      <Suspense>
        <AssignmentsDialog
          dialog={dialog}
          call={call}
          initial={initial}
          starts={assignmentStarts}
          startScope={JSON.stringify([local.id, courses.catalog.account, location ?? local.data.location.default()])}
          open={(sessionID) => ctx.tabs.open({ server: local.id, id: sessionID }, { focus: true })}
          changed={() => setAssignmentsVersion((value) => value + 1)}
          groups={groups}
          openGroup={openGroups}
        />
      </Suspense>
    ))
  }

  ctx.add(Command, () => ({
    id: "assignments",
    title: ctx.t("command.assignments"),
    slash: { name: "assignments" },
    enabled: remoteCourseActive() || (assignmentsOn() && trusted() && courses.signedIn()),
    run: () => {
      if (remoteCourseActive()) return void ctx.toast.show({ title: ctx.t("block.untrusted") })

      openAssignments()
    },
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

  const groupAvailable = () => drawsSidebar() && !!server()?.data.location.flag("jolli_group_chat")
  const openGroups = (id?: string) => builtin.layout.page("groups", id)

  const groupIdentity = createMemo(
    () => {
      const local = server()
      const account = courses.catalog.account

      return local && groupAvailable() ? { local, account, data: local.data } : undefined
    },
    undefined,
    { equals: (left, right) => left?.account === right?.account && left?.data === right?.data },
  )

  const [groups, setGroups] = createSignal<GroupChats>()
  const [groupCourse, setGroupCourse] = createSignal<string>()
  const [sidebar, setSidebar] = createSignal<ReturnType<typeof createSidebarNavigation>>()

  createKeyed(
    () => {
      const local = server()

      return drawsSidebar() && local ? local : undefined
    },
    (local) => {
      setSidebar(createSidebarNavigation({ ctx, server: () => server() ?? local, scope, groups, openGroup: openGroups }))
      onCleanup(() => setSidebar(undefined))
    },
    { equals: (left, right) => left.id === right.id },
  )
  ctx.add(BuiltinSidebar, {
    active: drawsSidebar,
    navigate: (offset) => sidebar()?.navigate(offset),
  })

  createKeyed(groupIdentity, (identity) => {
    const chats = createGroupChats({ server: identity.local, courses, feed: groupFeed })

    setGroups(chats)
    onCleanup(() => setGroups(undefined))
  })

  const startGroup = (courseID?: string) => {
    setGroupCourse(courseID)
    openGroups()
  }

  ctx.add(BuiltinPage, {
    id: "groups",
    render: (input) => (
      <Suspense fallback={<p class="p-4">{ctx.t("groupChat.loading")}</p>}>
        <Show when={groups()} keyed fallback={<p class="p-4">{ctx.t("groupChat.unavailable")}</p>}>
          {(chats) => (
            <GroupWorkspace
              ctx={ctx}
              server={chats.server}
              groups={chats}
              item={input.item}
              course={groupCourse()}
              open={openGroups}
              withdrew={(sessionID) => {
                // The session's Share band says where it stands in the chat: read its task again.
                groupShares.forget(sessionID)
                setPoll((value) => value + 1)
              }}
              close={() => {
                const local = server()

                if (local) builtin.layout.home({ server: local.id })
              }}
            />
          )}
        </Show>
      </Suspense>
    ),
  })

  ctx.add(BuiltinSlot, {
    at: "sidebar.section",
    render: () => (
      <Show when={sidebar()}>
        {(navigation) => (
          <JolliSidebar
            ctx={ctx}
            navigation={navigation()}
            server={navigation().server()}
            courses={courses}
            scope={scope}
            groups={groups()}
            openGroup={openGroups}
            startGroup={startGroup}
            assignmentList={(() => {
              const call = assignmentsOn() ? courseTask(navigation().server().id, workLocation()) : undefined

              return (
                call &&
                ((signal: AbortSignal) =>
                  call("list", {}, signal).then((output) => {
                    const decoded = decodeAssignments(output)

                    // A list Core could not give is a failure, never an empty list: the sidebar asks again for it.
                    if (Option.isNone(decoded)) throw new Error("Unreadable course assignment list")

                    if ("error" in decoded.value) throw new Error(decoded.value.error)

                    return decoded.value.assignments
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
      if (!local(input.target)) {
        if (input.target.type === "session" && remoteCourse(ctx.servers.get(input.target.server), input.target.sessionID))
          return ctx.t("block.untrusted")

        return undefined
      }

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
    render: (input) => {
      const remote = () => {
        const connection = ctx.servers.get(input.server)

        return connection && !connection.builtin ? connection : undefined
      }

      const directory = () => input.directory ?? input.project

      createKeyed(
        () => {
          const data = remote()?.data

          return data && { data, directory: directory() }
        },
        (key) => void key.data.location.flags.sync({ directory: key.directory }).catch(() => undefined),
        { equals: (previous, next) => previous.directory === next.directory && previous.data === next.data },
      )

      return (
        <>
          <Show when={remote()?.data.location.flag("jolli_session", { directory: directory() })}>
            <p class="px-1 text-13 text-v2-text-text-secondary">{ctx.t("block.untrusted")}</p>
          </Show>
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
        </>
      )
    },
  })

  // Who can read a course session on Jolli, per account: answers read as another account never show.
  const shares = createShares()
  const groupShares = createGroupShares(ctx.storage)

  // Only a root course session has a conversation on Jolli to share; a subagent's session has none of its own.
  const courseSession = (session: SessionRef | undefined) => {
    const info = session && session.server.id === server()?.id ? session.server.data.session.get(session.id) : undefined

    return !!info && !info.parentID && courses.signedIn() && !!courseBindingOf(info)
  }

  const coachingOn = () => drawsSidebar() && !!server()?.data.location.flag("jolli_coaching")

  const coaching = new WeakMap<ServerRef["data"], Map<string, ReturnType<typeof createCoachingNotes>>>()

  function createCoachingNotes(data: ServerRef["data"], sessionID: string) {
    return createRoot((dispose) => ({
      dispose,
      readers: 0,
      notes: createMemo((previous: { account: string; notes: ReturnType<typeof notesByPrompt> } | undefined) => {
        const account = courses.catalog.account

        if (!account || !courses.signedIn() || !courses.catalog.loaded) return
        const info = data.session.get(sessionID)
        const binding = info && !info.parentID ? courseBindingOf(info) : undefined
        const assistant = courses.assistant(binding?.assistantId)

        if (!assistant) return

        if (data.session.status(sessionID) !== "idle") return previous?.account === account ? previous : undefined

        return { account, notes: notesByPrompt(data.session.message.list(sessionID), assistant, courses.catalog.modelTiers) }
      }),
    }))
  }

  const watchCoaching = (session: SessionRef) => {
    if (session.server.id !== server()?.id) return
    const data = session.server.data
    const sessionID = session.id
    const sessions = coaching.get(data) ?? new Map<string, ReturnType<typeof createCoachingNotes>>()
    const entry = sessions.get(sessionID) ?? createCoachingNotes(data, sessionID)

    coaching.set(data, sessions)
    sessions.set(sessionID, entry)
    entry.readers += 1
    onCleanup(() => {
      entry.readers -= 1

      if (entry.readers > 0) return
      sessions.delete(sessionID)
      entry.dispose()
    })

    return entry.notes
  }

  ctx.add(BuiltinSlot, (): BuiltinSlot | undefined =>
    coachingOn()
      ? {
          at: "session.answer.end",
          render: (input) => {
            const notes = createMemo(() => watchCoaching(input.session))

            return (
              <Show when={notes()?.()?.notes.get(input.userMessageID)}>
                {(items) => (
                  <details class="mx-4 mb-2 rounded border border-v2-border-border-muted px-3 py-2 text-13-regular md:mx-6">
                    <summary class="cursor-pointer">{ctx.t("coaching.notes")}</summary>
                    <ul class="flex flex-col gap-2 pt-2">
                      <For each={items()}>{(item) => <li>{item.text}</li>}</For>
                    </ul>
                  </details>
                )}
              </Show>
            )
          },
        }
      : undefined,
  )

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
          group={{
            shares: groupShares,
            chats: groups,
            task: () => {
              const current = task.latest

              return current?.key === props.session.key ? current : undefined
            },
            refresh: () => setPoll((value) => value + 1),
            open: openGroups,
          }}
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

  const briefBinding = (session: SessionRef) =>
    session.server.id === server()?.id ? courseBindingOf(session.server.data.session.get(session.id)) : undefined

  function BriefButton(props: { session: SessionRef }) {
    const open = () => {
      const session = props.session
      const binding = briefBinding(session)

      if (!binding) return
      const assistant = courses.assistant(binding.assistantId)

      ctx.dialogs.open(() => (
        <Suspense>
          <BriefDialog
            ctx={ctx}
            session={session}
            title={assistant?.name ?? ctx.t("header.brief")}
            brief={assistant?.brief}
          />
        </Suspense>
      ))
    }

    return (
      <Show when={briefBinding(props.session)}>
        <ctx.ui.Button class="shrink-0" size="small" variant="ghost-muted" onClick={open}>
          {ctx.t("header.brief")}
        </ctx.ui.Button>
      </Show>
    )
  }

  ctx.add(BuiltinSlot, {
    at: "session.narrow.header",
    render: (input) => <BriefButton session={input.session} />,
  })

  ctx.add(Slot, {
    at: "session.header",
    render: (input) => (
      <>
        <BriefButton session={input.session} />
        <Show when={briefBinding(input.session)}>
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
      </>
    ),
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
      if (remoteCourse(input.session.server, input.session.id)) {
        const message = ctx.t("block.untrusted")

        return {
          label: ctx.t("block.untrusted.short"),
          title: message,
          icon: "warning",
          tone: "warning",
          run: () => ctx.toast.show({ title: message }),
        }
      }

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
  // The task reads started so far, by number: a card shared after a read began is named only by a later one.
  let taskReads = 0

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
      const read = ++taskReads

      const heading = await readTaskHeading({
        call: (method, input) => current.call(method, input, signal),
        sessionID: current.session.id,
        courseId: current.courseId,
      })

      if (heading === null) notTasks.add(current.session.key)

      return heading
        ? { key: current.session.key, sessionID: current.session.id, courseId: current.courseId, heading, read }
        : undefined
    },
  )

  // A read that says where the session stands in its task chat takes over from the card this window posted.
  createKeyed(
    () => task.latest,
    (latest) =>
      groupShares.settle({ sessionID: latest.sessionID, card: latest.heading.share?.card, read: latest.read }),
  )

  ctx.add(ComposerPill, {
    id: "task",
    show: (input) => {
      const current = task.latest

      if (!current || current.key !== input.session.key) return undefined
      const heading = current.heading

      // The composer cuts a long pill, so its title, shown on hover, carries the whole line.
      if (heading.access === "workable") {
        const line = taskLine(ctx.t, heading)

        return { label: line, title: line, run: () => openAssignments() }
      }

      const readOnly = heading.access === "read-only"
      // A task that can't be worked still says where it stands and when it was due, as the TUI's header does. A missed
      // task's "Closed · Not submitted" already says it can't be, so its pill leaves the access out to keep the date.
      const access = taskAccessLabel(ctx.t, readOnly, heading.reason)
      const line = `${access} · ${taskLine(ctx.t, heading)}`

      return {
        label: heading.standing?.missed ? taskLine(ctx.t, heading) : line,
        title: `${line} · ${ctx.t(readOnly ? "task.readOnly" : "task.unavailable")}`,
        run: () => openAssignments(heading.assignment),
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
    render: (props) => {
      const frame = usePanel()

      return (
        <Suspense>
          <Show when={frame.visible() && props.session.key} keyed>
            <AnswerSources ctx={ctx} session={props.session} />
          </Show>
        </Suspense>
      )
    },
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
            activity={assignmentsOn() ? activityNotice.view : undefined}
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
