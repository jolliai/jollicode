// JOLLI: which course session a terminal entry opens or resumes, ported from v1 `cli/cmd/run/course-session.ts`.
// Only `mini` opens course sessions from the command line; `run`, ACP and the GitHub Action refuse them (D1 = A),
// because nothing on those paths can tell the student's own typing from another program's.
import type { Jolli, OpenCodeClient, SessionInfo } from "@opencode/client/promise"
import { ClientError, isForbiddenError, isInvalidRequestError, isLocationNotFoundError } from "@opencode/client/promise"
import { courseBindingOf, type CourseBinding } from "@opencode/jolli/binding"
import { JOLLI_PROVIDER_IDS, isJolliProviderId } from "@opencode/jolli/gateway-config"
import { Lookup } from "@opencode/jolli/lookup"
import { BLOCKED_REASON, startRefusalMessage } from "@opencode/jolli/refusal"
import { SessionID } from "@opencode/schema/session-id"
import { Brand } from "@opencode/util/brand"
import { Effect } from "effect"
import { waitForIntegration } from "./services/plugin-startup"

const JOLLI_INTEGRATION = "jolli"

export const NO_COURSE_MESSAGE = `${Brand.name} needs a course for this session. Pass --course, choose one when mini asks, or use --continue / --session with a course session.`
export const SIGNED_OUT_MESSAGE = `Sign in to ${Brand.platform} first: run \`${Brand.bin} auth login\`, or run \`${Brand.bin}\` and use /login.`
export const SERVER_UNREACHABLE_MESSAGE = `Could not read your ${Brand.platform} sign-in from the ${Brand.name} server. Try again; with --server, check that the server is running and accepts this client.`
export const UNREACHABLE_MESSAGE = `Could not reach ${Brand.platform} to read your courses. Check your connection and try again.`
export const START_UNREACHABLE_MESSAGE = `Could not reach ${Brand.platform} to start this session. Try again.`
export const START_REFUSED_MESSAGE = `${Brand.platform} refused to start this session.`
export const START_FAILED_MESSAGE = `${Brand.platform} did not start this session.`
export const NO_RESUMED_COURSE_MESSAGE = `Could not read this session's course, so ${Brand.name} cannot start a new one here. Restart with \`${Brand.bin} mini --course <id>\`.`
export const NO_COURSE_SESSION_MESSAGE = "No session with a course to continue here. Start one with --course <id>."
export const UNBOUND_RESUME_MESSAGE = `This session has no course, so ${Brand.name} cannot continue it. Start a new session with --course <id>.`
export const ASSISTANT_WITHOUT_COURSE_MESSAGE = "--assistant requires --course"
export const COURSE_WITH_RESUME_MESSAGE =
  "--course and --assistant start a new session; --continue and --session keep the course of the session they resume."
export const NO_CHANNEL_MESSAGE = `Course chats need the ${Brand.name} terminal on this computer, which can vouch for your typing. Run \`${Brand.bin} mini\` in a terminal without --server.`
export const COURSES_OFF_MESSAGE = `--course and --assistant need course sessions, which are not turned on for this folder.`
const ELSEWHERE = `Open course chats in \`${Brand.bin}\`, \`${Brand.bin} mini\` or the ${Brand.name} desktop app.`
export const RUN_COURSE_MESSAGE = `\`${Brand.bin} run\` does not open or continue course sessions. Run \`${Brand.bin} mini --course <id-or-code>\` in a terminal, then type your message. To resume, use \`${Brand.bin} mini --continue\`. Course prompts require interactive input.`
export const ACP_COURSE_MESSAGE = `Course sessions are not available to editor (ACP) clients. ${ELSEWHERE}`

/** Its message is shown to the student as is; `code` is a refusal code the message leaves out, for the log. */
export class CourseSessionError extends Error {
  override readonly name = "CourseSessionError"

  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message)
  }
}

export type ModelChoice = { readonly providerID: string; readonly modelID: string }

/**
 * `model` is the student's `--model`, refused when the assistant does not grant it. `prefer` is a model they are
 * already on (the one `/new` leaves with), kept only when the grant allows it.
 */
export type ModelRequest = { readonly model?: string; readonly prefer?: string }

export type Resolved = {
  readonly binding: CourseBinding
  readonly course: Jolli.Course
  readonly assistant: Jolli.Assistant
  readonly model: ModelChoice | undefined
}

export type Opened = {
  readonly session: SessionInfo
  readonly hasOpener: boolean
  /** The model the session was actually opened with, which the first prompt runs on. */
  readonly model?: ModelChoice & { readonly variant?: string }
  readonly grant: readonly string[]
}

/** One row of the in-mini picker: a course and one of its assistants open for a new session now. */
export type Choice = CourseBinding & {
  readonly course: string
  readonly assistant: string
  readonly description?: string
  readonly default: boolean
}

type Location = { readonly directory: string }

export function choose(
  catalog: Pick<Jolli.Catalog, "courses" | "assistants">,
  input: { course: string; assistant?: string } & ModelRequest,
  now: Date,
): Resolved {
  const course = findCourse(catalog, input.course)
  const reason = Lookup.blockedReason(catalog, course, now)
  if (reason) throw new CourseSessionError(`${course.code} cannot start a new session now (${BLOCKED_REASON[reason]}).`)
  const startable = Lookup.startableAssistants(course, Lookup.assistantsForCourse(catalog, course.id), now)
  const assistant = input.assistant
    ? findAssistant(course, startable, input.assistant)
    : Lookup.pickAssistant(startable, Lookup.defaultAssistantFor(catalog, course.id)?.id)
  if (!assistant) throw notStartable(input.assistant ?? "default", course, startable)
  return {
    binding: { courseId: course.id, assistantId: assistant.id },
    course,
    assistant,
    model: chooseModel(course, assistant, input),
  }
}

/** The rows the picker offers, grouped by course in the catalogue's order; the course's default comes first. */
export function choices(catalog: Pick<Jolli.Catalog, "courses" | "assistants">, now: Date): Choice[] {
  return Lookup.orgGroups(catalog.courses.filter((course) => Lookup.canStartSession(catalog, course.id, now))).flatMap(
    (group) =>
      group.rows.flatMap((course) => {
        const label = [group.label, `${course.code} — ${course.title}`].filter(Boolean).join(" · ")
        const preferred = Lookup.defaultAssistantFor(catalog, course.id)?.id
        return Lookup.startableAssistants(course, Lookup.assistantsForCourse(catalog, course.id), now).map(
          (assistant) => ({
            courseId: course.id,
            assistantId: assistant.id,
            course: label,
            assistant: assistant.name,
            description: assistant.blurb || undefined,
            default: assistant.id === preferred,
          }),
        )
      }),
  )
}

/** Why no course can start, for a student who has none to pick from. */
export function nothingToStart(catalog: Pick<Jolli.Catalog, "courses" | "assistants">, now: Date) {
  if (catalog.courses.length === 0) return "No courses yet. Ask your instructor to add you to one."
  const reasons = catalog.courses.flatMap((course) => {
    const reason = Lookup.blockedReason(catalog, course, now)
    return reason ? [`${course.code} (${BLOCKED_REASON[reason]})`] : []
  })
  return `None of your courses can start a new session now: ${reasons.join(", ")}.`
}

/** Reads a fresh catalogue for a signed-in student, or explains why there is none. */
export async function catalog(client: OpenCodeClient, location: Location) {
  await requireSignedIn(client, location)
  return freshCatalog(client)
}

export async function resolve(
  client: OpenCodeClient,
  input: { course?: string; assistant?: string; location: Location; now: Date } & ModelRequest,
) {
  if (!input.course) throw new CourseSessionError(NO_COURSE_MESSAGE)
  return choose(
    await catalog(client, input.location),
    { course: input.course, assistant: input.assistant, model: input.model, prefer: input.prefer },
    input.now,
  )
}

/**
 * The course and assistant of the session being left, decided again for a new session started from it (`/new` after
 * `--continue` or `--session`, which name no course of their own).
 */
export async function resolveFrom(
  client: OpenCodeClient,
  sessionID: string | undefined,
  input: { location: Location; now: Date } & ModelRequest,
) {
  const current = sessionID ? await client.session.get({ sessionID }).catch(() => undefined) : undefined
  const binding = current ? await bindingOf(client, current).catch(() => undefined) : undefined
  if (!binding) throw new CourseSessionError(NO_RESUMED_COURSE_MESSAGE)
  return resolve(client, { course: binding.courseId, assistant: binding.assistantId, ...input })
}

/**
 * The grant of a resumed session's assistant, for the model picker; refuses a `--model` it does not grant, before any
 * turn is sent. `null` is a grant nobody could read.
 *
 * ⚠ NOT `choose`: a resumed session is not a new one, so a course closed to new sessions does not stop it here; only
 * the model is checked. An assistant the catalogue no longer lists is left to the gateway.
 *
 * ⚠ WITHOUT A `--model` THERE IS NOTHING TO REFUSE, so an unreachable catalogue only leaves the grant unknown — which
 * the picker takes as "no switching", never as "no restriction".
 */
export async function checkResume(
  client: OpenCodeClient,
  binding: CourseBinding,
  input: { model?: string },
): Promise<readonly string[] | null> {
  const current = await freshCatalog(client).catch((error) => {
    if (input.model) throw error
    return undefined
  })
  if (!current) return null
  const course = Lookup.courseById(current, binding.courseId)
  const assistant = Lookup.assistantsForCourse(current, binding.courseId).find(
    (item) => item.id === binding.assistantId,
  )
  if (!course || !assistant) return null
  if (input.model) chooseModel(course, assistant, { model: input.model })
  return assistant.allowedModelIds
}

/**
 * Opens a course session on the gateway. Every course session starts through Start, as the TUI and the desktop app
 * start theirs: it is the only route that binds a session to a course.
 *
 * ⚠ THE ID IS THE CLIENT'S, AND A START THAT GOT NO ANSWER IS ASKED ONCE MORE UNDER IT. The gateway may have made the
 * conversation all the same, and a fresh ID would orphan it and its opener. A 4xx is an answer: it made nothing.
 */
export async function start(
  client: OpenCodeClient,
  resolved: Resolved,
  input: { location: Location; agent?: string; variant?: string; title?: string; id?: string },
): Promise<Opened> {
  const request = {
    id: input.id ?? SessionID.create(),
    title: input.title,
    agent: input.agent,
    model: resolved.model
      ? { providerID: resolved.model.providerID, id: resolved.model.modelID, variant: input.variant }
      : undefined,
    location: { directory: input.location.directory },
    courseId: resolved.binding.courseId,
    assistantId: resolved.binding.assistantId,
  }
  const ask = () =>
    client.experimental.jolli.session.start(request).then(
      (result) => ({ result, unanswered: result.status === "unreachable" }),
      (error: unknown) => {
        if (isInvalidRequestError(error) || isForbiddenError(error) || isLocationNotFoundError(error))
          throw new CourseSessionError(error.message || START_REFUSED_MESSAGE)
        if (error instanceof ClientError) return { result: undefined, unanswered: true }
        throw error
      },
    )
  const first = await ask()
  const answer = first.unanswered ? await ask() : first
  const result = answer.result
  if (!result || result.status === "unreachable") throw new CourseSessionError(START_UNREACHABLE_MESSAGE)
  if (result.status === "refused")
    throw new CourseSessionError(startRefusalMessage(result.code) ?? START_FAILED_MESSAGE, result.code)
  const opened = result.session.model
  return {
    session: result.session,
    hasOpener: result.opener,
    model: opened
      ? { providerID: opened.providerID, modelID: opened.id, variant: opened.variant }
      : resolved.model && { ...resolved.model, variant: input.variant },
    grant: resolved.assistant.allowedModelIds,
  }
}

/** The course a session belongs to: its own binding, or its nearest bound ancestor's, as Core reads it. */
export async function bindingOf(client: Pick<OpenCodeClient, "session">, session: SessionInfo) {
  const visited = new Set<string>()
  let current: SessionInfo | undefined = session
  while (current && !visited.has(current.id)) {
    visited.add(current.id)
    const binding = courseBindingOf(current)
    if (binding) return binding
    if (!current.parentID) return undefined
    current = await client.session.get({ sessionID: current.parentID })
  }
  return undefined
}

function chooseModel(course: Jolli.Course, assistant: Jolli.Assistant, request: ModelRequest) {
  /**
   * ⚠ AN EMPTY GRANT LIFTS THE ASSISTANT'S LIMIT, NOT THE JOLLI ONE. `isModelAllowed` takes an empty list as "any
   * model", but the course gate runs only on Jolli's providers: another provider's model would pass here and leave a
   * course session whose turns never reach the course.
   */
  const granted = (key: string | undefined) => {
    const parsed = Lookup.parseModelKey(key?.split("#")[0])
    return parsed &&
      isJolliProviderId(parsed.providerID) &&
      Lookup.isModelAllowed(assistant.allowedModelIds, parsed.providerID, parsed.modelID)
      ? parsed
      : undefined
  }
  if (request.model) {
    const parsed = granted(request.model)
    if (parsed) return parsed
    const available = assistant.allowedModelIds.length
      ? assistant.allowedModelIds.join(", ")
      : `any model from ${JOLLI_PROVIDER_IDS.join(", ")}`
    throw new CourseSessionError(
      `${request.model} is not available to ${assistant.name} in ${course.code}. Available: ${available}`,
    )
  }
  /**
   * ⚠ THE TEACHER'S DEFAULT IS NOT GUARANTEED TO BE IN THEIR OWN GRANT — the gateway does not enforce it, and sending
   * it would have the first turn refused. It is passed over for the grant's first model.
   */
  return granted(request.prefer) ?? granted(assistant.modelId) ?? granted(assistant.allowedModelIds[0])
}

async function requireSignedIn(client: OpenCodeClient, location: Location) {
  // Plugins load asynchronously; a cold folder may not list the Jolli integration yet.
  const integration = await Effect.runPromise(
    waitForIntegration(client, { location, integrationID: JOLLI_INTEGRATION }).pipe(Effect.option),
  )
  // No answer is not a signed-out answer: telling the student to sign in would send them the wrong way.
  if (integration._tag === "None") throw new CourseSessionError(SERVER_UNREACHABLE_MESSAGE)
  if (integration.value.connections.length === 0) throw new CourseSessionError(SIGNED_OUT_MESSAGE)
}

async function freshCatalog(client: OpenCodeClient) {
  const response = await client.experimental.jolli.course.list({ fresh: true }).catch(() => undefined)
  if (response?.status !== "ok") throw new CourseSessionError(UNREACHABLE_MESSAGE)
  return response
}

function findCourse(catalog: Pick<Jolli.Catalog, "courses" | "assistants">, value: string) {
  const byId = Lookup.courseById(catalog, value)
  if (byId) return byId
  const wanted = value.toLowerCase()
  const byCode = catalog.courses.filter((course) => course.code.toLowerCase() === wanted)
  if (byCode.length > 1) {
    const ids = byCode.map((course) => course.id).join(", ")
    throw new CourseSessionError(`More than one course is called "${value}". Pass its id: ${ids}`)
  }
  if (byCode.length === 1) return byCode[0]
  const list = catalog.courses.map((course) => `${course.code} (${course.id})`).join(", ") || "none"
  throw new CourseSessionError(`No course "${value}" among your ${Brand.platform} courses. Your courses: ${list}`)
}

function findAssistant(course: Jolli.Course, startable: readonly Jolli.Assistant[], value: string) {
  const byId = startable.find((assistant) => assistant.id === value)
  if (byId) return byId
  const wanted = value.toLowerCase()
  const byName = startable.filter((assistant) => assistant.name.toLowerCase() === wanted)
  if (byName.length > 1) {
    const ids = byName.map((assistant) => assistant.id).join(", ")
    throw new CourseSessionError(`More than one assistant in ${course.code} is called "${value}". Pass its id: ${ids}`)
  }
  return byName[0]
}

function notStartable(value: string, course: Jolli.Course, startable: readonly Jolli.Assistant[]) {
  const list = startable.map((assistant) => `${assistant.name} (${assistant.id})`).join(", ") || "none"
  return new CourseSessionError(`No assistant "${value}" is open for new sessions in ${course.code}. Open now: ${list}`)
}
