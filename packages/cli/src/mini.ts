import { Service, type Endpoint } from "@opencode/client/effect/service"
import { ClientError, OpenCode, type OpenCodeClient, type SessionInfo } from "@opencode/client/promise"
import type { MiniFrontendInput } from "@opencode/tui/mini"
import { courseBindingOf } from "@opencode/jolli/binding"
import { noTimeoutFetch } from "@opencode/util/no-timeout-fetch"
import { setTimeout } from "node:timers/promises"
import { readStdin } from "./util/io"
import { createMiniHost, INTERACTIVE_INPUT_ERROR, usingInteractiveStdin } from "./mini-host"
import { ManagedLauncher } from "./services/managed-launcher"
import {
  findSession,
  parseSessionTargetModel,
  resolveSessionTarget,
  type SessionTargetPreparation,
} from "./session-target"
import {
  ASSISTANT_WITHOUT_COURSE_MESSAGE,
  bindingOf,
  catalog,
  checkResume,
  choices,
  choose,
  COURSE_WITH_RESUME_MESSAGE,
  CourseSessionError,
  COURSES_OFF_MESSAGE,
  NO_CHANNEL_MESSAGE,
  NO_COURSE_MESSAGE,
  NO_COURSE_SESSION_MESSAGE,
  nothingToStart,
  resolve,
  resolveFrom,
  start,
  UNBOUND_RESUME_MESSAGE,
} from "./course-entry"
import { notFound } from "./services/plugin-startup"

export type MiniCommandInput = {
  server: {
    endpoint: Endpoint
    fetch?: typeof fetch
    onStreamChange?: (active: boolean) => void
    environment?: Readonly<Record<string, string>>
    reconnect?: (signal: AbortSignal) => Promise<Endpoint>
    reconnectTarget?: (signal: AbortSignal) => Promise<Endpoint>
    // JOLLI: the private interactive channel, when this terminal has one; course input goes only through it.
    interactive?: MiniFrontendInput["interactive"]
  }
  continue?: boolean
  session?: string
  // JOLLI: the course (id or code) and assistant (id or name) a new session starts in.
  course?: string
  assistant?: string
  fork?: boolean
  model?: string
  agent?: string
  prompt?: string
  replay?: boolean
  replayLimit?: number
  demo?: boolean
  tuiConfig?: MiniFrontendInput["tuiConfig"]
  config?: MiniFrontendInput["config"]
  paths: { home: string; state: string; log: string }
}

type Model = MiniFrontendInput["model"]
type CoursePick = Parameters<MiniFrontendInput["target"]>[2]
type Target = Awaited<ReturnType<MiniFrontendInput["target"]>>
type CourseSession = NonNullable<Target["course"]>

class MiniInputError extends Error {}

export async function runMini(input: MiniCommandInput) {
  try {
    validate(input)
    await usingInteractiveStdin(async (terminal) => {
      const initialInput = mergeInput(process.stdin.isTTY ? undefined : await readStdin(), input.prompt)
      const frontendTask = import("@opencode/tui/mini")
      const directory = process.cwd()
      const { reconnectTarget, ...connection } = createMiniConnection(input.server, input.agent)
      const requested = parseModel(input.model)
      const model = requested ? { providerID: requested.providerID, modelID: requested.id } : undefined
      const targets = createMiniTargets({
        directory,
        continue: input.continue,
        session: input.session,
        fork: input.fork,
        model: input.model,
        agent: input.agent,
        course: input.course,
        assistant: input.assistant,
        interactive: input.server.interactive,
        environment: input.server.environment,
      })
      const resolveTarget = async (initial: OpenCodeClient, signal: AbortSignal, pick: CoursePick) => {
        const resolved = await resolveMiniTarget({
          sdk: initial,
          reconnect: reconnectTarget,
          signal,
          resolve: (client) => targets.target(client, signal, pick),
        })
        return { sdk: resolved.sdk, ...resolved.value }
      }
      const frontend = await frontendTask
      return frontend.runMiniFrontend({
        host: createMiniHost({ terminal, directory, paths: input.paths }),
        ...connection,
        directory,
        target: resolveTarget,
        createSession: targets.create,
        interactive: input.server.interactive,
        agent: input.agent,
        model,
        variant: requested?.variant,
        files: [],
        initialInput,
        replay: input.replay ?? true,
        replayLimit: input.replayLimit,
        demo: input.demo,
        tuiConfig: input.tuiConfig,
        config: input.config,
      })
    })
  } catch (error) {
    if (
      error instanceof MiniInputError ||
      error instanceof CourseSessionError ||
      (error instanceof Error && error.message === INTERACTIVE_INPUT_ERROR)
    )
      fail(error.message)
    throw error
  }
}

/**
 * @internal Exported for course entry tests.
 *
 * Which session mini opens or resumes, and what `/new` opens. JOLLI: where course sessions are on, a new session opens
 * in a course through Start and a resumed one must already have a course; both need the private interactive channel.
 */
export function createMiniTargets(input: {
  directory: string
  continue?: boolean
  session?: string
  fork?: boolean
  model?: string
  agent?: string
  course?: string
  assistant?: string
  interactive?: MiniFrontendInput["interactive"]
  environment?: Readonly<Record<string, string>>
}) {
  const requested = parseModel(input.model)
  const prepare = prepareTarget(input.agent)
  const environment = input.environment
  const location = { directory: input.directory }
  const interactive = input.interactive
  // JOLLI: a course session can only be fed from a terminal that can vouch for the student's typing.
  const courseOptions = (directory: string): CourseSession =>
    interactive
      ? {
          choices: async (client) => {
            const current = await catalog(client, { directory })
            return choices(current, new Date())
          },
        }
      : { unavailable: NO_CHANNEL_MESSAGE }
  const plainTarget = (client: OpenCodeClient, signal: AbortSignal, selected?: SessionInfo) =>
    resolveSessionTarget({
      client,
      location,
      continue: input.continue,
      session: selected ?? input.session,
      fork: input.fork,
      model: requested,
      agent: input.agent,
      environment,
      prepare,
      signal,
    }).catch((error) => {
      if (error instanceof Error && error.message === "Session not found") throw new MiniInputError(error.message)
      throw error
    })
  // Start is a mutation. A transport retry during setup must reuse the session opened by the first attempt.
  let initial: Awaited<ReturnType<typeof start>> | undefined
  const courseTarget = async (
    client: OpenCodeClient,
    signal: AbortSignal,
    pick: CoursePick,
    selected?: SessionInfo,
  ) => {
    if (input.course && !interactive) throw new CourseSessionError(NO_CHANNEL_MESSAGE)
    const course = courseOptions(selected?.location.directory ?? input.directory)
    const missing = input.session && !input.fork && !selected
    if (input.continue || (input.session && !(missing && interactive))) {
      const resumed: { binding?: CourseSession["binding"]; grant?: CourseSession["grant"] } = {}
      const target = await resolveSessionTarget({
        client,
        location,
        continue: input.continue,
        session: selected ?? input.session,
        fork: input.fork,
        model: requested,
        agent: input.agent,
        environment,
        signal,
        // `--continue` resumes the latest root session that has a course, not simply the latest one.
        match: interactive ? (session) => courseBindingOf(session) !== undefined : undefined,
        prepare: async (next) => {
          if (!next.session) {
            if (interactive && input.continue) throw new CourseSessionError(NO_COURSE_SESSION_MESSAGE)
            return prepare(next)
          }
          resumed.binding = await bindingOf(client, next.session)
          if (!resumed.binding && interactive) throw new CourseSessionError(UNBOUND_RESUME_MESSAGE)
          if (resumed.binding && !interactive) throw new CourseSessionError(NO_CHANNEL_MESSAGE)
          if (resumed.binding) resumed.grant = await checkResume(client, resumed.binding, { model: input.model })
          return prepare(next)
        },
      }).catch((error) => {
        if (error instanceof Error && error.message === "Session not found") throw new MiniInputError(error.message)
        throw error
      })
      return { ...describe(target), course: { ...course, ...resumed } }
    }
    if (!interactive) return { ...describe(await plainTarget(client, signal)), course }
    const now = new Date()
    const resolved = input.course
      ? await resolve(client, { course: input.course, assistant: input.assistant, model: input.model, location, now })
      : await chooseCourse(client, pick, now)
    initial = await start(client, resolved, {
      location,
      agent: input.agent,
      variant: requested?.variant,
      id: missing ? input.session : undefined,
    })
    return describeOpened(client, initial, signal)
  }
  // Without --course, one startable course opens with its default assistant, as the TUI's picker does; a real
  // choice opens the picker in mini.
  const chooseCourse = async (client: OpenCodeClient, pick: CoursePick, now: Date) => {
    const current = await catalog(client, location)
    const rows = choices(current, now)
    if (rows.length === 0) throw new CourseSessionError(nothingToStart(current, now))
    const courses = new Set(rows.map((row) => row.courseId))
    const chosen = courses.size === 1 ? { courseId: rows[0].courseId, assistantId: undefined } : await pick(rows)
    if (!chosen) throw new CourseSessionError(NO_COURSE_MESSAGE)
    return choose(current, { course: chosen.courseId, assistant: chosen.assistantId, model: input.model }, now)
  }
  const describeOpened = async (
    client: OpenCodeClient,
    opened: Awaited<ReturnType<typeof start>>,
    signal?: AbortSignal,
  ) => {
    if (environment !== undefined)
      await client.session.environment({ sessionID: opened.session.id, variables: environment }, { signal })
    const resolvedLocation = await client.location.get(
      { location: { directory: opened.session.location.directory } },
      { signal },
    )
    // Start only signals whether an opener exists. A failed display read must not discard the new session.
    const opener = opened.hasOpener
      ? await client.experimental.jolli.session.get({ sessionID: opened.session.id }, { signal }).then(
          (record) => record.opener,
          () => undefined,
        )
      : undefined
    return {
      course: {
        ...courseOptions(resolvedLocation.directory),
        binding: courseBindingOf(opened.session),
        opener,
        grant: opened.grant,
      },
      sessionID: opened.session.id,
      sessionTitle: opened.session.title,
      location: resolvedLocation,
      // The first prompt runs on the model the session was actually opened with.
      model: opened.model ? { providerID: opened.model.providerID, modelID: opened.model.modelID } : undefined,
      variant: opened.model?.variant,
      agent: opened.session.agent ?? input.agent,
      resume: false,
    }
  }
  const create = async (
    client: OpenCodeClient,
    next: {
      location: { directory: string }
      agent: string | undefined
      model: Model
      variant: string | undefined
      from?: string
      course?: { courseId: string; assistantId: string }
    },
    signal?: AbortSignal,
  ): Promise<Target> => {
    const plain = () =>
      resolveSessionTarget({
        client,
        location: { directory: next.location.directory },
        agent: next.agent,
        environment,
        model: next.model
          ? { providerID: next.model.providerID, id: next.model.modelID, variant: next.variant }
          : undefined,
        prepare,
        signal,
      }).then(describe)
    if (!(await coursesOn(client, next.location))) {
      if (next.course) throw new CourseSessionError(COURSES_OFF_MESSAGE)
      return plain()
    }
    if (!interactive) return { ...(await plain()), course: courseOptions(next.location.directory) }
    /**
     * ⚠ DECIDED AGAIN FOR EVERY `/new`, NOT REUSED FROM STARTUP. An assistant's window can close, and its opener or
     * grant change, while the terminal stays open. The model the student is on now is kept when the grant still
     * allows it, and otherwise gives way to the default rather than refusing the session.
     */
    const request = {
      prefer: next.model && `${next.model.providerID}/${next.model.modelID}`,
      location: next.location,
      now: new Date(),
    }
    const resolved = next.course
      ? await resolve(client, { course: next.course.courseId, assistant: next.course.assistantId, ...request })
      : await resolveFrom(client, next.from, request)
    const opened = await start(client, resolved, {
      location: next.location,
      agent: next.agent,
      variant: next.variant,
    })
    return describeOpened(client, opened, signal)
  }
  const target = async (client: OpenCodeClient, signal: AbortSignal, pick: CoursePick): Promise<Target> => {
    if (initial) return describeOpened(client, initial, signal)
    // An explicit session may live in a different project with different course settings.
    const selected = input.session ? await findSession(client, input.session, signal) : undefined
    if (await coursesOn(client, { directory: selected?.location.directory ?? input.directory }))
      return courseTarget(client, signal, pick, selected)
    // JOLLI: says only that course sessions are off here, never what the catalogue holds.
    if (input.course || input.assistant) throw new MiniInputError(COURSES_OFF_MESSAGE)
    return describe(await plainTarget(client, signal, selected))
  }
  return { target, create }
}

function describe(target: Awaited<ReturnType<typeof resolveSessionTarget>>) {
  return {
    sessionID: target.session.id,
    sessionTitle: target.session.title,
    location: target.location,
    model: target.model ? { providerID: target.model.providerID, modelID: target.model.id } : undefined,
    variant: target.model?.variant,
    agent: target.agent,
    resume: target.resume,
  }
}

/**
 * JOLLI: course sessions need both Jolli flags for the folder, as the server's Start route does. During setup
 * a transport failure or a managed-policy refusal reaches the target retry unchanged.
 */
function coursesOn(client: OpenCodeClient, location: { directory: string }) {
  return client.experimental.flag.get({ location }).then(
    (response) => response.data["jolli_login"] === true && response.data["jolli_session"] === true,
    (error: unknown) => {
      if (notFound(error)) return false
      throw error
    },
  )
}

/** @internal Exported for CLI boundary tests. */
export function createMiniConnection(input: MiniCommandInput["server"], agent?: string) {
  // Service resolution can predate an arbitrarily long wait for piped input.
  input.onStreamChange?.(false)
  const make = (endpoint: Endpoint) =>
    OpenCode.make({
      baseUrl: endpoint.url,
      headers: Service.headers(endpoint),
      // Session waits can remain idle until background work finishes.
      fetch: input.fetch ?? noTimeoutFetch,
    })
  const reconnect = (resolve: MiniCommandInput["server"]["reconnect"]) =>
    resolve ? async (signal: AbortSignal) => make(await resolve(signal)) : undefined
  return {
    sdk: make(input.endpoint),
    onStreamChange: input.onStreamChange,
    createSession: async (client, next, signal) => {
      const target = await resolveSessionTarget({
        client,
        location: { directory: next.location.directory },
        agent: next.agent,
        environment: input.environment,
        model: next.model
          ? { providerID: next.model.providerID, id: next.model.modelID, variant: next.variant }
          : undefined,
        prepare: prepareTarget(agent),
        signal,
      })
      return {
        sessionID: target.session.id,
        sessionTitle: target.session.title,
        location: target.location,
        model: target.model ? { providerID: target.model.providerID, modelID: target.model.id } : undefined,
        variant: target.model?.variant,
        agent: target.agent,
        resume: false,
      }
    },
    reconnect: reconnect(input.reconnect),
    reconnectTarget: reconnect(input.reconnectTarget),
  } satisfies Pick<MiniFrontendInput, "sdk" | "createSession" | "onStreamChange" | "reconnect"> & {
    reconnectTarget?: MiniFrontendInput["reconnect"]
  }
}

/** @internal Exported for reconnect lifecycle tests. */
export async function resolveMiniTarget<A>(input: {
  sdk: OpenCodeClient
  reconnect?: (signal: AbortSignal) => Promise<OpenCodeClient>
  signal: AbortSignal
  resolve: (sdk: OpenCodeClient) => Promise<A>
}) {
  // Share the retry limit across service discovery and the subsequent read. A
  // successful discovery doesn't imply that the Location request will succeed.
  const retries = 2
  let sdk = input.sdk
  for (let attempt = 0; ; attempt++) {
    if (attempt > 0 && input.reconnect) {
      await setTimeout(250, undefined, { signal: input.signal })
      try {
        sdk = await input.reconnect(input.signal)
      } catch (error) {
        if (error instanceof ManagedLauncher.PolicyError || input.signal.aborted || attempt >= retries) throw error
        continue
      }
    }
    try {
      return { sdk, value: await input.resolve(sdk) }
    } catch (error) {
      if (!(error instanceof ClientError) || error.reason !== "Transport") throw error
      // The SDK wraps a refusal from the guarded fetch as a transport failure.
      if (error.cause instanceof ManagedLauncher.PolicyError) throw error.cause
      if (!input.reconnect || input.signal.aborted || attempt >= retries) throw error
    }
  }
}

export function validateMiniTerminal() {
  if (!process.stdout.isTTY) fail("opencode mini requires a TTY stdout")
}

/** @internal Exported for testing. */
export function mergeInput(piped: string | undefined, prompt: string | undefined) {
  if (!prompt) return piped || undefined
  if (!piped) return prompt
  return piped + "\n" + prompt
}

function validate(input: MiniCommandInput) {
  validateMiniTerminal()
  if (input.replayLimit !== undefined && (!Number.isInteger(input.replayLimit) || input.replayLimit <= 0)) {
    fail("--replay-limit must be a positive integer")
  }
  if (input.fork && !input.continue && !input.session) fail("--fork requires --continue or --session")
  const course = courseOptionError(input)
  if (course) fail(course)
}

/** @internal Exported for option tests. JOLLI: course options name a new session; a resumed one keeps its own. */
export function courseOptionError(input: Pick<MiniCommandInput, "course" | "assistant" | "continue" | "session">) {
  if (input.assistant && !input.course) return ASSISTANT_WITHOUT_COURSE_MESSAGE
  if ((input.course || input.assistant) && (input.continue || input.session)) return COURSE_WITH_RESUME_MESSAGE
}

function parseModel(value?: string) {
  try {
    return parseSessionTargetModel(value)
  } catch {
    throw new MiniInputError("--model must use the format provider/model[#variant]")
  }
}

function prepareTarget(requestedAgent?: string): SessionTargetPreparation {
  return async (input) => ({ model: input.model, agent: requestedAgent ?? input.agent })
}

function fail(message: string): never {
  process.stderr.write(`\x1b[91m\x1b[1mError: \x1b[0m${message}\n`)
  process.exit(1)
}
