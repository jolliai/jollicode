// The builtin Jolli Code TUI plugin: course catalogue, course and assistant pickers, the course gate,
// and the Jolli sign-in and sign-out entries. See specs/v2/jolli-tui.md.
import { courseBindingOf } from "@opencode/jolli/binding"
import { Lookup } from "@opencode/jolli/lookup"
import { Plugin } from "@opencode/plugin/tui"
import { Brand } from "@opencode/util/brand"
import type { LocationRef, OpenCodeClient } from "@opencode/client"
import { createEffect, createMemo, createSignal, on, onCleanup, Show } from "solid-js"
import { DialogIntegration } from "../../component/dialog-integration"
import { useConnected } from "../../component/use-connected"
import { useClient, useHostExtension, type InteractiveCourseTask } from "../../context/client"
import { useData } from "../../context/data"
import { useLocal } from "../../context/local"
import { useLocation } from "../../context/location"
import { useLog } from "../../context/log"
import { usePromptRef } from "../../context/prompt"
import { useRoute } from "../../context/route"
import { usePlugin } from "../../plugin/context"
import { DialogConfirm } from "../../ui/dialog-confirm"
import { useDialog } from "../../ui/dialog"
import { useToast } from "../../ui/toast"
import { createActivityNotice } from "./activity-notice"
import { CourseStatus, HomeBrief } from "./course-status"
import { createCourseStore, type CourseStore, type RememberedCourses } from "./course-store"
import { SessionTop } from "./session-top"
import { createAnswerSources, Sources, type AnswerSourcesStore } from "./sources"
import { TaskHeader } from "./task-header"
import { createCourseStart } from "./start"
import { DialogCourseAssignments } from "./dialog-assignments"
import { DialogAssistant, DialogCourse, DialogCourseGate, DialogLogout } from "./dialogs"
import { JOLLI_INTEGRATION } from "./integration"

// A terminal without the private interactive channel (`--server`) cannot vouch for the student's typing.
const UNTRUSTED = `Course chats need the ${Brand.name} terminal on this computer. Run ${Brand.bin} without --server.`

export default Plugin.define({
  id: "jolli.tui",
  setup(context) {
    const remembered = context.storage.store<RememberedCourses>("courses", { initial: { accounts: {} } })
    const [prompts, setPrompts] = context.storage.store("prompts", { initial: { signIn: false } })
    // Built once host hooks are reachable (in the app slot below) and read by the other slots.
    const [shared, setShared] = createSignal<{
      readonly courses: CourseStore
      readonly starting: () => boolean
      readonly sessions: () => boolean
      readonly bound: (sessionID: string) => boolean
      readonly courseOf: (sessionID: string) => string | undefined
      readonly api: () => OpenCodeClient
      readonly request: () => InteractiveCourseTask | undefined
      readonly location: () => LocationRef
      readonly busy: (sessionID: string) => boolean
      readonly sources: AnswerSourcesStore
      readonly connected: () => boolean
    }>()

    context.ui.slot({
      append: "app",
      render() {
        // Host hooks are only reachable from a render with an owner, not from setup or command callbacks.
        const client = useClient()
        const data = useData()
        const currentLocation = useLocation()
        const route = useRoute()
        const dialog = useDialog()
        const toast = useToast()
        const connected = useConnected()
        const host = useHostExtension()
        const plugins = usePlugin()
        const local = useLocal()
        const promptRef = usePromptRef()

        const location = () => currentLocation.ref ?? data.location.default()
        // Memoized: a location or flag refresh that leaves the answer unchanged must not reload the catalogue.
        const login = createMemo(() => data.location.flag("jolli_login", location()))
        const sessions = createMemo(() => login() && data.location.flag("jolli_session", location()))
        const groupChat = createMemo(() => login() && data.location.flag("jolli_group_chat", location()))
        createEffect(
          on(location, (ref) => {
            if (!data.location.flags.list(ref)) void data.location.flags.sync(ref).catch(() => undefined)
          }),
        )

        const integration = createMemo(() =>
          data.location.integration.list(location())?.find((item) => item.id === JOLLI_INTEGRATION),
        )
        const signedIn = createMemo(() => (integration()?.connections.length ?? 0) > 0)
        // A session that is not itself bound inherits its parent's course, as Core reads it. A child's view loads its
        // parent for the breadcrumb label (`ui/session-link.ts`), so the walk reaches it.
        const bindingOf = (sessionID: string) => {
          const visited = new Set<string>()
          let id: string | undefined = sessionID
          while (id && !visited.has(id)) {
            visited.add(id)
            const session = data.session.get(id)
            const binding = courseBindingOf(session)
            if (binding) return binding
            id = session?.parentID
          }
          return undefined
        }
        const courses = createCourseStore({
          load: (fresh) => client.api.experimental.jolli.course.list(fresh ? { fresh } : undefined),
          enabled: sessions,
          signedIn,
          session: () =>
            route.data.type === "session"
              ? { id: route.data.sessionID, binding: bindingOf(route.data.sessionID) }
              : undefined,
          remembered,
        })
        // The event carries no payload: read the catalogue again and let its account decide.
        onCleanup(client.event.on("integration.updated", () => courses.refresh(false)))

        // The school activity notice, checked beside a course session when it opens and whenever a run starts in it (a
        // prompt the student sent starts one). It never holds up a send: unconfirmed, it only means nothing is captured.
        const activityNotice = createActivityNotice({
          api: () => client.api,
          dialog,
          log: useLog({ component: "jolli.activity-notice" }),
        })
        const sameCourse = (
          previous: { sessionID: string; courseId: string } | undefined,
          next: { sessionID: string; courseId: string } | undefined,
        ) => previous?.sessionID === next?.sessionID && previous?.courseId === next?.courseId
        const noticeCourse = createMemo(
          () => {
            if (route.data.type !== "session" || !sessions() || !signedIn()) return undefined
            const sessionID = route.data.sessionID
            const courseId = bindingOf(sessionID)?.courseId
            return courseId ? { sessionID, courseId } : undefined
          },
          undefined,
          { equals: sameCourse },
        )
        const noticeRun = createMemo(
          () => {
            const current = noticeCourse()
            return current && data.session.status(current.sessionID) === "running" ? current : undefined
          },
          undefined,
          { equals: sameCourse },
        )
        createEffect(on(noticeCourse, (current) => current && activityNotice.check(current.courseId)))
        createEffect(on(noticeRun, (current) => current && activityNotice.check(current.courseId)))
        // A sign-out or another account: a notice read or shown for the account signed in before is dropped. The first
        // sign-in, or the integration list arriving, drops nothing: no check runs while signed out.
        const connection = createMemo(() => JSON.stringify(integration()?.connections ?? []))
        createEffect(
          on(connection, (next, previous) => previous && previous !== "[]" && activityNotice.reset(), { defer: true }),
        )

        // Indexed: the model filter asks for every model in a catalogue.
        const providerIntegrations = createMemo(
          () => new Map((data.location.provider.list(location()) ?? []).map((item) => [item.id, item.integrationID])),
        )
        const providerIntegration = (providerID: string) => providerIntegrations().get(providerID)
        const trusted = () => client.interactivePrompt !== undefined
        const courseStart = createCourseStart({
          api: () => client.api,
          onCreated: (handler) => client.event.on("session.created", (event) => handler(event.data.sessionID)),
          remember: data.session.remember,
          known: (sessionID) => data.session.get(sessionID) !== undefined,
          draft: courses.draft.value,
          refresh: courses.refresh,
          notify: (message, variant) => toast.show({ message, variant, duration: 5000 }),
        })
        setShared({
          courses,
          starting: courseStart.starting,
          sessions,
          bound: (sessionID) => !!bindingOf(sessionID),
          courseOf: (sessionID) => bindingOf(sessionID)?.courseId,
          api: () => client.api,
          request: () => client.interactiveCourseTask,
          location,
          busy: (sessionID) => data.session.status(sessionID) === "running",
          sources: createAnswerSources({
            api: () => client.api,
            location,
            listen: (handler) => client.event.listen(({ details }) => handler(details.type, details.data)),
            connected: () => client.connection.status() === "connected",
          }),
          connected: () => client.connection.status() === "connected",
        })
        onCleanup(() => setShared(undefined))
        // Course sessions start on the gateway only for a Jolli model, from a terminal that can vouch for the student.
        const startsCourse = (model: { providerID: string }) =>
          sessions() &&
          trusted() &&
          !!courses.draft.value() &&
          providerIntegration(model.providerID) === JOLLI_INTEGRATION

        const signIn = () => {
          dialog.replace(() => (
            <DialogIntegration
              integrationID={JOLLI_INTEGRATION}
              autoConnect
              onConnected={() => (sessions() ? openCourse() : dialog.clear())}
            />
          ))
        }
        /** Resolves whether the credential is gone. */
        const signOut = async () => {
          if (!signedIn()) {
            toast.show({ message: `Not signed in to ${Brand.platform}`, variant: "info" })
            dialog.clear()
            return false
          }
          return client.api.experimental.credential.logout({ integrationID: JOLLI_INTEGRATION }).then(
            () => {
              toast.show({ message: `Signed out of ${Brand.platform}`, variant: "info" })
              return true
            },
            () => {
              toast.show({ message: `Could not sign out of ${Brand.platform}`, variant: "error", duration: 5000 })
              return false
            },
          )
        }
        // Set by the gate's "Use a different account" until the sign-in it promised opens.
        const [switching, setSwitching] = createSignal(false)
        const openLogout = () => {
          // An explicit /logout is not the gate's account switch, even if that one never saw its sign-out land.
          setSwitching(false)
          if (!signedIn()) return void signOut()
          dialog.replace(() => <DialogLogout signOut={signOut} />)
        }
        // The gate's "Use a different account": the first-run prompt was already spent, so nothing else would offer
        // the sign-in after the sign-out. It opens once the integration reports the credential gone; opened sooner,
        // it would offer to manage the account just removed.
        createEffect(
          on(
            () => switching() && !signedIn(),
            (due) => {
              if (!due) return
              setSwitching(false)
              signIn()
            },
          ),
        )
        const switchAccount = () => {
          if (!signedIn()) return signIn()
          dialog.replace(() => <DialogLogout signOut={() => signOut().then((done) => done && setSwitching(true))} />)
        }
        const openCourse = () => {
          // Refused before a course is drafted, so no Start is attempted from this terminal.
          if (!trusted()) return toast.show({ message: UNTRUSTED, variant: "info", duration: 5000 })
          if (!signedIn())
            return toast.show({ message: `Sign in to ${Brand.platform} with /login first.`, variant: "info" })
          dialog.replace(() => <DialogCourse courses={courses} signedIn={signedIn} />)
        }

        onCleanup(
          host.register({
            submitBlocker(input) {
              if (!sessions() || input.mode === "shell") return undefined
              // A model the student picked from another integration is outside the course gate.
              if (input.model && providerIntegration(input.model.providerID) !== JOLLI_INTEGRATION) return undefined
              if (!trusted() && signedIn()) return UNTRUSTED
              if (courseStart.starting()) return "Starting the chat — one moment."
              if (!input.sessionID && courses.assistant()?.opensConversation)
                return "This assistant opens the conversation — clear the prompt and press Enter to start."
              return courses.blocked()
            },
            // The picker offers what the course assistant grants; the gateway is what enforces it.
            modelFilter(model) {
              const assistant = sessions() ? courses.assistant() : undefined
              if (!assistant || providerIntegration(model.providerID) !== JOLLI_INTEGRATION) return true
              return Lookup.isModelAllowed(assistant.allowedModelIds, model.providerID, model.modelID)
            },
            emptyModelLabel() {
              if (!login() || !integration() || signedIn()) return undefined
              return { provider: Brand.platform, model: "Sign in with /login" }
            },
            // A model the student picks is remembered per assistant, so a pick made for one course does not
            // override another assistant's default.
            modelSelectionScope() {
              const draft = sessions() ? courses.draft.value() : undefined
              return draft && JSON.stringify([draft.courseId, draft.assistantId])
            },
            preferredModel() {
              const assistant = sessions() ? courses.assistant() : undefined
              const model = Lookup.parseModelKey(assistant?.modelId)
              if (!assistant || !model) return undefined
              return Lookup.isModelAllowed(assistant.allowedModelIds, model.providerID, model.modelID)
                ? model
                : undefined
            },
            sessionStart(input) {
              // A startup or program submission cannot vouch for the student, so it never opens a course chat.
              if (!input.interactive || !startsCourse(input.model)) return undefined
              return courseStart.start(input)
            },
            emptySubmit(input) {
              // Like a typed start: only the student's own Enter opens a course chat.
              if (!input.interactive || !startsCourse(input.model) || !courses.assistant()?.opensConversation)
                return undefined
              // The host checks a typed prompt's model before sending; an empty Enter only reaches this hook, so check here.
              if (!local.model.available({ providerID: input.model.providerID, modelID: input.model.id })) {
                toast.show({
                  title: "Model unavailable",
                  message: `${input.model.providerID}/${input.model.id} is not available in this session's location`,
                  variant: "warning",
                })
                return Promise.resolve(false)
              }
              return courseStart.start(input).then((sessionID) => {
                if (sessionID) route.navigate({ type: "session", sessionID })
                return !!sessionID
              })
            },
            connect() {
              if (!login() || !integration()) return false
              if (signedIn()) {
                toast.show({
                  message: `Already signed in to ${Brand.name}. Use /logout to switch accounts.`,
                  variant: "info",
                })
                return true
              }
              signIn()
              return true
            },
          }),
        )

        // First run: ask once before opening a browser, so a student is never surprised by one. Like the release
        // highlights, it only opens into an idle home screen once plugins are ready, and it is opened untracked: the
        // dialog store is a signal this effect would otherwise follow, re-opening the dialog without end. It counts
        // as asked once the student closes it.
        let prompted = false
        createEffect(
          on(
            () =>
              login() &&
              plugins.ready() &&
              client.connection.status() === "connected" &&
              !!integration() &&
              !signedIn() &&
              !connected() &&
              !prompts.signIn,
            (due) => {
              if (!due || prompted || dialog.stack.length > 0 || route.data.type !== "home") return
              if (promptRef.current?.current.text) return
              prompted = true
              dialog.replace(
                () => (
                  <DialogConfirm
                    title={`Sign in to ${Brand.platform}`}
                    message="Press enter to open your browser, or esc to skip and run /login later."
                    label={{ confirm: "Sign in", cancel: "Later" }}
                    onConfirm={() => queueMicrotask(signIn)}
                  />
                ),
                () =>
                  void setPrompts((draft) => {
                    draft.signIn = true
                  }),
              )
            },
          ),
        )
        // Nothing to start: say why and offer the two ways out. Memoized like the picker below: a catalogue reload or a
        // window boundary that leaves the student stuck must not reopen a gate they closed.
        const stuck = createMemo(() => trusted() && (courses.noCourses() || courses.unreachable()))
        createEffect(
          on(
            stuck,
            // Only into an idle home screen: inside a session or over another dialog the student can carry on.
            (stuck) =>
              stuck &&
              route.data.type === "home" &&
              dialog.stack.length === 0 &&
              dialog.replace(() => (
                <DialogCourseGate courses={courses} switchAccount={switchAccount} chooseCourse={openCourse} />
              )),
          ),
        )
        // A real choice between courses opens the picker by itself, once the remembered course was read. Memoized so
        // a catalogue reload that leaves the choice open does not remount the picker, and only into an idle home
        // screen so it never replaces another dialog; sending without a course still says to press /course.
        const needsChoice = createMemo(() => trusted() && courses.needsChoice())
        createEffect(
          on(
            needsChoice,
            (needed) => needed && route.data.type === "home" && dialog.stack.length === 0 && openCourse(),
          ),
        )

        context.keymap.layer(() => ({
          mode: "global",
          commands: [
            {
              id: "jolli.course",
              title: "Switch course",
              group: "Agent",
              palette: true,
              slash: { name: "course" },
              enabled: sessions,
              suggested: () => signedIn() && !courses.current(),
              run: openCourse,
            },
            {
              id: "jolli.assistant",
              title: "Switch assistant",
              group: "Agent",
              palette: true,
              slash: { name: "assistant" },
              enabled: sessions,
              run: () =>
                trusted()
                  ? dialog.replace(() => <DialogAssistant courses={courses} />)
                  : toast.show({ message: UNTRUSTED, variant: "info", duration: 5000 }),
            },
            {
              id: "jolli.assignments",
              title: "Course assignments",
              group: "Session",
              palette: true,
              slash: { name: "assignments", aliases: ["assignment"] },
              // Task starts and turn-ins are signed by this terminal, so only a local terminal offers them.
              enabled: () => sessions() && client.interactiveCourseTask !== undefined,
              run: () => {
                const request = client.interactiveCourseTask
                if (!request) return
                dialog.replace(() => (
                  <DialogCourseAssignments
                    request={request}
                    location={location()}
                    open={(sessionID) => route.navigate({ type: "session", sessionID })}
                    groupChat={groupChat() ? client.api.experimental.jolli.groupChat : undefined}
                  />
                ))
              },
            },
            {
              id: "jolli.activity",
              title: "Course activity report",
              group: "Integration",
              palette: true,
              enabled: () => sessions() && signedIn(),
              run: activityNotice.view,
            },
            {
              id: "jolli.logout",
              title: `Sign out of ${Brand.platform}`,
              group: "Integration",
              palette: true,
              slash: { name: "logout", aliases: ["signout"] },
              enabled: login,
              run: openLogout,
            },
          ],
        }))
        return null
      },
    })

    context.ui.slot({
      append: "prompt.footer.status",
      render: () => (
        <Show when={shared()?.sessions() && shared()}>
          {(current) => <CourseStatus courses={current().courses} starting={current().starting} />}
        </Show>
      ),
    })
    context.ui.slot({
      append: "session.composer.top",
      render: (input) => (
        <Show when={shared()?.sessions() && shared()}>
          {(current) => (
            <Show when={current().request()}>
              {(request) => (
                <Show when={current().courseOf(input.sessionID)}>
                  {(courseId) => (
                    <TaskHeader
                      sessionID={input.sessionID}
                      courseId={courseId()}
                      request={request()}
                      location={current().location()}
                      busy={() => current().busy(input.sessionID)}
                    />
                  )}
                </Show>
              )}
            </Show>
          )}
        </Show>
      ),
    })
    context.ui.slot({
      append: "experimental.session.answer",
      render: (input) => (
        <Show
          when={
            shared()?.sessions() &&
            shared()?.bound(input.sessionID) &&
            // Core selects sources only for an assistant that shows them, so only a catalogue that says this one does
            // not hides them; an assistant it no longer lists, or a catalogue not read yet, still shows what was saved.
            shared()?.courses.assistant()?.guardrails.showCitations !== false &&
            shared()
          }
        >
          {(current) => <Sources sessionID={input.sessionID} messageID={input.messageID} sources={current().sources} />}
        </Show>
      ),
    })
    context.ui.slot({
      append: "home.footer",
      render: () => (
        <Show when={shared()?.sessions() && shared()}>{(current) => <HomeBrief courses={current().courses} />}</Show>
      ),
    })
    context.ui.slot({
      append: "experimental.session.header",
      render: (input) => (
        <Show when={shared()?.sessions() && shared()}>
          {(current) => (
            <SessionTop
              sessionID={input.sessionID}
              bound={current().bound(input.sessionID)}
              courses={current().courses}
              api={current().api}
              connected={current().connected}
            />
          )}
        </Show>
      ),
    })
  },
})
