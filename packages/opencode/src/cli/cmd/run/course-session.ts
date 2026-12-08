import { courseBindingOf, type CourseBinding, type SessionLike } from "@opencode-ai/core/jolli/binding"
import { isJolliConnected, JOLLI_PROVIDER_IDS } from "@opencode-ai/core/jolli/gateway-config"
import { Lookup } from "@opencode-ai/core/jolli/lookup"
import { openerTextOf, settleStart } from "@opencode-ai/core/jolli/opener"
import { BLOCKED_REASON, startRefusalMessage } from "@opencode-ai/core/jolli/refusal"
import type { PermissionV1 } from "@opencode-ai/core/v1/permission"
import type { Jolli } from "@opencode-ai/schema/jolli"
import type { OpencodeClient } from "@opencode-ai/sdk/v2"
import { SessionID } from "@/session/schema"

export const NO_COURSE_MESSAGE =
  "Jolli Code needs a course for this session. Pass --course, run `jollicode` to choose one, or use --continue / --session with a course session."
export const SIGNED_OUT_MESSAGE =
  "Sign in to Jolli first: run `jollicode auth login`, or run `jollicode` and use /login."
export const SERVER_UNREACHABLE_MESSAGE =
  "Could not read your Jolli sign-in from the Jolli Code server. Try again; with --attach, check that the server is running and accepts this client."
export const UNREACHABLE_MESSAGE = "Could not reach Jolli to read your courses. Check your connection and try again."
export const START_UNREACHABLE_MESSAGE = "Could not reach Jolli to start this session. Try again."
export const START_REFUSED_MESSAGE = "Jolli refused to start this session."
export const START_FAILED_MESSAGE = "Jolli did not start this session."
export const CREATE_FAILED_MESSAGE = "Could not start this session. Try again."
export const NO_RESUMED_COURSE_MESSAGE =
  "Could not read this session's course, so Jolli Code cannot start a new one here. Restart with `jollicode --mini --course <id>`."
export const NO_COURSE_SESSION_MESSAGE = "No session with a course to continue here. Start one with --course <id>."
export const UNBOUND_RESUME_MESSAGE =
  "This session has no course, so Jolli Code cannot continue it. Start a new session with --course <id>."

export type CourseClient = {
  readonly provider: Pick<OpencodeClient["provider"], "list">
  readonly jolli: Pick<OpencodeClient["jolli"], "course">
  readonly session: Pick<OpencodeClient["session"], "create" | "get" | "jolliStart">
}

export type ModelChoice = { readonly providerID: string; readonly modelID: string }

/**
 * `model` is the student's `--model`, refused when the assistant does not grant it. `prefer` is a model
 * they are already on (the one `/new` leaves with), kept only when the grant allows it.
 */
export type ModelRequest = { readonly model?: string; readonly prefer?: string }

export type Resolved = {
  readonly binding: CourseBinding
  readonly course: Jolli.Course
  readonly assistant: Jolli.Assistant
  readonly model: ModelChoice | undefined
  // What decided `model`, so a decision taken again on a fresh catalogue asks the same question.
  readonly request: ModelRequest
}

export type NewSession = {
  readonly title?: string
  readonly agent?: string
  readonly variant?: string
  readonly permission: PermissionV1.Ruleset
}

export type Opened = {
  readonly id: string
  readonly title?: string
  readonly directory?: string
  readonly opener?: string
  // The model and grant of the assistant the session was actually opened with, which a stale catalogue
  // can have changed since `resolve`. The first prompt runs on this model, not on the one resolved.
  readonly model?: ModelChoice
  readonly grant: readonly string[]
}

/** Its message is shown to the student as is; `code` is a refusal code the message leaves out, for the log. */
export class CourseSessionError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message)
  }
}

export function choose(
  catalog: Jolli.Catalog,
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
    request: { model: input.model, prefer: input.prefer },
  }
}

export async function resolve(
  client: CourseClient,
  input: { course?: string; assistant?: string; now: Date } & ModelRequest,
): Promise<Resolved> {
  if (!input.course) throw new CourseSessionError(NO_COURSE_MESSAGE)
  const providers = await client.provider.list().catch(() => undefined)
  // No answer is not a signed-out answer: telling the student to sign in would send them the wrong way.
  if (!providers?.data) throw new CourseSessionError(SERVER_UNREACHABLE_MESSAGE)
  if (!isJolliConnected(providers.data.connected)) throw new CourseSessionError(SIGNED_OUT_MESSAGE)
  const catalog = await freshCatalog(client)
  return choose(
    catalog,
    { course: input.course, assistant: input.assistant, model: input.model, prefer: input.prefer },
    input.now,
  )
}

/**
 * The course and assistant of the session being left, decided again for a new session started from it
 * (`/new` after `--continue` or `--session`, which name no course of their own).
 */
export async function resolveFrom(
  client: CourseClient,
  sessionID: string | undefined,
  input: { now: Date } & ModelRequest,
): Promise<Resolved> {
  const current = sessionID ? await client.session.get({ sessionID }).catch(() => undefined) : undefined
  const binding = courseBindingOf(current?.data)
  if (!binding) throw new CourseSessionError(NO_RESUMED_COURSE_MESSAGE)
  return resolve(client, {
    course: binding.courseId,
    assistant: binding.assistantId,
    model: input.model,
    prefer: input.prefer,
    now: input.now,
  })
}

/**
 * The grant of a resumed session's assistant, for the model picker (`grant`); refuses a `--model` it
 * does not grant, before any turn is sent. `null` is a grant nobody could read.
 *
 * ⚠ NOT `choose`: a resumed session is not a new one, so a course closed to new sessions does not stop
 * it here; only the model is checked. An assistant the catalogue no longer lists is left to the gateway.
 *
 * ⚠ THE CATALOGUE IS READ ONLY WHEN SOMETHING USES IT. A one-shot `run --continue` has no `--model` to
 * check and no picker to fill, and a fresh read can hold its prompt for as long as the read's deadline.
 *
 * ⚠ WITHOUT A `--model` THERE IS NOTHING TO REFUSE, so an unreachable catalogue only leaves the grant
 * unknown — which the picker takes as "no switching", never as "no restriction".
 */
export async function checkResume(
  client: CourseClient,
  binding: CourseBinding,
  input: { model?: string; grant: boolean },
): Promise<readonly string[] | null> {
  if (!input.model && !input.grant) return null
  const catalog = await freshCatalog(client).catch((error) => {
    if (input.model) throw error
    return undefined
  })
  if (!catalog) return null
  const course = Lookup.courseById(catalog, binding.courseId)
  const assistant = Lookup.assistantsForCourse(catalog, binding.courseId).find(
    (item) => item.id === binding.assistantId,
  )
  if (!course || !assistant) return null
  if (input.model) chooseModel(course, assistant, { model: input.model })
  return assistant.allowedModelIds
}

/**
 * Shows a Start opener in a non-interactive run, before the student's prompt is sent: as an `opener`
 * event when `emit` takes it (`--format json`), else through `write`.
 */
export function showOpener(
  opener: string | undefined,
  emit: (type: string, data: Record<string, unknown>) => boolean,
  write: (text: string) => void,
) {
  if (!opener || emit("opener", { text: opener })) return
  write(opener)
}

export async function open(client: CourseClient, resolved: Resolved, session: NewSession): Promise<Opened> {
  if (resolved.assistant.opensConversation) return start(client, resolved, session)
  const created = await client.session.create({
    title: session.title,
    agent: session.agent,
    permission: [...session.permission],
    model: modelInput(resolved, session),
    metadata: { jolli: resolved.binding },
  })
  // A 400 here is the server refusing a binding the cached catalogue still offered; one fresh read
  // decides again, and Start (which asks the gateway itself) is the only retry — never a loop.
  if (created.response?.status === 400) {
    const catalog = await freshCatalog(client)
    const again = choose(
      catalog,
      // The same question as before, not the answer it got: a default the teacher has since replaced
      // is not the student's `--model`, and holding the new grant to it would refuse a usable default.
      { course: resolved.binding.courseId, assistant: resolved.binding.assistantId, ...resolved.request },
      new Date(),
    )
    return start(client, again, session)
  }
  if (!created.data) throw new CourseSessionError(CREATE_FAILED_MESSAGE)
  return {
    id: created.data.id,
    title: created.data.title,
    directory: created.data.directory,
    model: resolved.model,
    grant: resolved.assistant.allowedModelIds,
  }
}

async function freshCatalog(client: CourseClient) {
  const response = await client.jolli.course({ fresh: true })
  if (response.data?.status !== "ok") throw new CourseSessionError(UNREACHABLE_MESSAGE)
  return response.data as Jolli.Catalog
}

function findCourse(catalog: Jolli.Catalog, value: string) {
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
  throw new CourseSessionError(`No course "${value}" among your Jolli courses. Your courses: ${list}`)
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

function chooseModel(course: Jolli.Course, assistant: Jolli.Assistant, request: ModelRequest) {
  /**
   * ⚠ AN EMPTY GRANT LIFTS THE ASSISTANT'S LIMIT, NOT THE JOLLI ONE. `isModelAllowed` takes an empty list
   * as "any model", but only Jolli's providers are left once the CLI is locked down: another provider's
   * model would pass here and fail on the first turn, leaving a session that cannot answer.
   */
  const granted = (key: string | undefined) => {
    const parsed = Lookup.parseModelKey(key)
    return parsed &&
      isJolliProvider(parsed.providerID) &&
      Lookup.isModelAllowed(assistant.allowedModelIds, parsed.providerID, parsed.modelID)
      ? parsed
      : undefined
  }
  const value = request.model
  if (value) {
    const parsed = granted(value)
    if (parsed) return parsed
    const available = assistant.allowedModelIds.length
      ? assistant.allowedModelIds.join(", ")
      : `any model from ${JOLLI_PROVIDER_IDS.join(", ")}`
    throw new CourseSessionError(
      `${value} is not available to ${assistant.name} in ${course.code}. Available: ${available}`,
    )
  }
  /**
   * ⚠ THE TEACHER'S DEFAULT IS NOT GUARANTEED TO BE IN THEIR OWN GRANT — the gateway does not enforce
   * it, and sending it would have the first turn refused. It is passed over for the grant's first model,
   * as the app's selection does (`ModelGrant`).
   */
  return granted(request.prefer) ?? granted(assistant.modelId) ?? granted(assistant.allowedModelIds[0])
}

/**
 * The session `--continue` resumes: the latest root session with a course.
 *
 * ⚠ NOT SIMPLY THE LATEST. Sessions started with a personal key before this release, and those `acp`,
 * `github` and `pr` still start, have no course and can never be continued; one of them being newest
 * must not hide the course session the student was working in.
 */
export function latestCourseSession<T extends SessionLike & { parentID?: string }>(sessions: readonly T[]) {
  return sessions.find((session) => !session.parentID && courseBindingOf(session))
}

function isJolliProvider(providerID: string) {
  return JOLLI_PROVIDER_IDS.includes(providerID)
}

function modelInput(resolved: Resolved, session: NewSession) {
  if (!resolved.model) return undefined
  return { providerID: resolved.model.providerID, id: resolved.model.modelID, variant: session.variant }
}

async function start(client: CourseClient, resolved: Resolved, session: NewSession): Promise<Opened> {
  const input = {
    title: session.title,
    agent: session.agent,
    permission: [...session.permission],
    model: modelInput(resolved, session),
    courseId: resolved.binding.courseId,
    assistantId: resolved.binding.assistantId,
    // Sent, not left to the server: a Start that got no answer is retried under it, or the gateway's
    // conversation (and its opener) would be orphaned behind a new one.
    sessionID: SessionID.descending(),
  }
  const ask = () => settleStart(client.session.jolliStart(input, { throwOnError: true }))
  const first = await ask()
  const answer = first.unanswered ? await ask() : first
  const result = answer.result
  if (answer.unanswered) throw new CourseSessionError(START_UNREACHABLE_MESSAGE)
  if (!result) throw new CourseSessionError(START_REFUSED_MESSAGE)
  if (result.status === "unreachable") throw new CourseSessionError(START_UNREACHABLE_MESSAGE)
  if (result.status === "refused") {
    throw new CourseSessionError(
      result.message ?? startRefusalMessage(result.code) ?? START_FAILED_MESSAGE,
      result.code,
    )
  }
  // Start keeps the opener on the session it made, not as a message.
  return {
    id: result.session.id,
    title: result.session.title,
    directory: result.session.directory,
    opener: openerTextOf(result.session),
    model: resolved.model,
    grant: resolved.assistant.allowedModelIds,
  }
}

export * as RunCourseSession from "./course-session"
