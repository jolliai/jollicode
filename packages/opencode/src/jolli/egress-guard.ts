/**
 * WHETHER A JOLLI CODE CALL THAT WOULD SEND TEXT OFF THE STUDENT'S MACHINE MAY RUN: a page fetch, a web search
 * or a shell command that may reach the network, judged before it runs on the arguments it would run with.
 *
 * Engine 9 reads supported literal commands and checks their arguments and destinations. Under `enforce` and
 * `unknown`, a call that carries a secret this session read is refused, but only `enforce` closes the outlets: under
 * `unknown` the match is refused as unchecked and the outlets stay open. An opaque command is refused as unchecked
 * unless the guard confirms a match, and so is every outlet call when the turn's parent chain, its sources or its
 * table cannot be established (below). The gateway uses the same classifier and matcher, but for cmd, which it cannot
 * tell: when the bash tool runs under cmd the built-in check reads only cmd's own `cd` and `echo`, and data rules also
 * match a command the gateway reads as sending nothing (see `CheckInput.cmd`).
 *
 * ⚠ ONCE A SESSION HAS READ A PROTECTED VALUE, EVERY SHELL COMMAND THE ENGINE CANNOT READ IS REFUSED. That takes in
 * every redirection, even to an ordinary project file, and everyday local work such as `mkdir`, `sed`, `pytest`,
 * `npm install` and here-documents, which engine 8 let through when their text carried no secret. It is the chosen trade: what the guard cannot read it cannot clear. The refusal
 * names the forms the engine reads, so the agent can retry with one (see {@link UNREADABLE_SHELL_HINT}).
 *
 * ⚠ A REFUSAL CLOSES ITS OWN SESSION AND ITS DESCENDANTS, NEVER ITS PARENT OR SIBLINGS. A refused subagent can
 * still return the secret to its parent, which may send it on transformed (base64, say). That is a known gap:
 * transformed secrets are outside the guard's reach anyway, closing only stops a retry after a refusal, and
 * closing the whole tree would let one false positive in a subagent stop every shell in the turn.
 *
 * ⚠ THE STEP THAT PRODUCED THE CALL DECIDES THE MODE. The gateway states each step's mode, rule revision and key
 * in its response (`EgressSteps`). `off` and `shadow` let every call run. `enforce` refuses one that carries a
 * secret this session read, and closes the outlets until the student's next message. An explicit `unknown`
 * refuses a matching call as unchecked. A headerless step needs separate confirmation of off or shadow
 * to authorize any outlet, and a step without a binding refuses every outlet.
 *
 * ⚠ NO RELIABLE ANSWER IS A REFUSAL. Under `enforce` and `unknown`, an outlet call is refused as unchecked when
 * the step's rule table cannot be made current, the sources cannot be read in time, the engine throws, or the
 * call cannot be named. The outlet stays open, so the next call tries again. Without the step's table, a call is an
 * outlet when the held or the bundled table counts it, and a page fetch or web search always is.
 *
 * ⚠ A REFUSAL IS A PLAIN ERROR WHOSE MESSAGE THE MODEL READS WORD FOR WORD. It opens with the marker the gateway
 * verifies on the next step (`egress-marker.ts`), tagged with the step's key; with no key the tag is `-`.
 *
 * ⚠ AN INSTITUTION'S DATA RULES ARE CHECKED UNDER EVERY MODE, `off` INCLUDED (engine 10). A step whose response names
 * a data rule device set refuses an outlet call that carries a match, `refused`, with the rule's title, and closes the
 * outlets as `enforce` does; a set that cannot be had in time refuses the call as unchecked. A shell command the engine
 * cannot read is never refused for a data rule: the gateway records it. Code Mode's own fetches and shell calls are not
 * checked here.
 *
 * ⚠ A REPORT CARRIES NO TEXT. Each refusal is reported for reference, in the background and at most three times:
 * counts, sizes, tool names and revisions only. No outlet text, source text, secret or key is logged or sent.
 */
export * as EgressGuard from "./egress-guard"

import { Cause, Effect, Exit, Option, Result, Schedule, Schema } from "effect"
import { FetchHttpClient } from "effect/unstable/http"
import type { SessionV1 } from "@opencode-ai/core/v1/session"
import { scopedRequest, sendEgressReport } from "@opencode-ai/core/jolli/api"
import { blockedText, firstHit, ruleTextsOf } from "@opencode-ai/core/jolli/egress-data-rules"
import { refusalTag, refusalText, type RefusalKind } from "@opencode-ai/core/jolli/egress-marker"
import {
  outletOf,
  readShellArguments,
  type OutletCall,
  type ShellOptions,
} from "@opencode-ai/core/jolli/egress-outlets"
import { JolliEgressRuleStore } from "@opencode-ai/core/jolli/egress-rule-store"
import { ENGINE_VERSION, SCHEMA_VERSION } from "@opencode-ai/core/jolli/egress-rules"
import { matchSecretsForCall, type MatchResult } from "@opencode-ai/core/jolli/egress-secrets"
import { EgressSteps, type EgressStepBinding } from "@opencode-ai/core/jolli/egress-step"
import { isJolliProviderId } from "@opencode-ai/core/jolli/gateway-config"
import type { OrgScope } from "@opencode-ai/core/jolli/org-scoped-id"
import { JolliSession } from "@opencode-ai/core/jolli/session"
import { Session } from "@/session/session"
import { SessionID } from "@/session/schema"
import { MessageV2 } from "@/session/message-v2"
import { askerTextsOf, sourcesOf, type Source } from "./egress-sources"

/** The deadline for each gateway request of a rule lookup, for the source read, and for the outlet-text scan. */
const CHECK_TIMEOUT = "5 seconds"

/** How many times a report is sent before it is given up. */
const REPORT_TRIES = 3

/** How many sessions above a subagent are walked to find the session the student writes in. */
const MAX_ANCESTORS = 8

/** What the gateway's report schema holds a request id, a name and a conversation id to. */
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:\d{1,6}$/
const NAME = /^[A-Za-z0-9_.:-]+$/
const MAX_TOOL_NAME = 128
const MAX_SERVICE_NAME = 64
const MAX_CONVERSATION_ID = 200
const MAX_TOOL_INDEX = 1000
const MAX_MATCHES = 256
const MAX_SOURCES = 64

/**
 * Whether this build's bundled table compiles, read once when the module loads. Without it the guard has no table
 * to judge by, so it never declares itself to the gateway, which then refuses an enforced step.
 */
export const ready = Option.isSome(Option.liftThrowable(JolliEgressRuleStore.bundled)())

/**
 * What a step tells the gateway of this guard: its engine, the schema it reads and the revision of `org`'s
 * current table, or undefined while it is not ready, which an enforcing org refuses.
 */
export function declaration(rules: JolliEgressRuleStore.CurrentRules, org = "none") {
  if (!ready) return undefined
  return { engine: ENGINE_VERSION, schema: SCHEMA_VERSION, rules: rules.revision, org }
}

export interface CheckInput {
  readonly sessionID: string
  /** The assistant message the call belongs to, which names the step it was bound under. */
  readonly assistantMessageID: string
  readonly tool: string
  /** The arguments the tool will run with, after every plugin rewrote them. */
  readonly args: unknown
  /** The call's ordinal among the calls of its tool in the step's reply. */
  readonly toolIndex: number | undefined
  /** The history the model saw when it made the call. */
  readonly messages: ReadonlyArray<SessionV1.WithParts>
  readonly org: OrgScope | undefined
  readonly providerID: string
  /**
   * The bash tool runs its commands under cmd, which runs a same-named script from the working directory before most
   * programs, so the built-in check reads only cmd's own commands. The gateway cannot tell, so that check is stricter
   * here. Data rules still match a command's words as the gateway reads them, and also match those of a command the
   * gateway reads as sending nothing, as a script cmd runs in its place gets them.
   */
  readonly cmd?: boolean
  /** Admission snapshot captured before the provider request, never advanced by an in-flight submission. */
  readonly studentAdmission: {
    readonly unavailable?: boolean
    readonly visible: number
    readonly closureFloor: number
    /** Undefined if this turn could not establish its complete parent chain. */
    readonly ancestors: ReadonlyArray<{ readonly id: string; readonly visible: number }> | undefined
  }
}

/**
 * What the guard decided of a call, and on which branch: `allowed` when it checked the call and found nothing,
 * `shadow` or `off` when the step's mode let it through unchecked, `not_outlet` when the call sends nothing off
 * the machine, or `refused` with the kind and the text the call is refused with.
 */
export type Verdict =
  | { readonly guard: "allowed" | "shadow" | "not_outlet" | "off" }
  | { readonly guard: "refused"; readonly refusal: RefusalKind; readonly refuse: string }

/** A verdict that lets the call run. */
function passes(guard: Exclude<Verdict["guard"], "refused">): Verdict {
  return { guard }
}

/** Whether the call may run, and on which branch the guard decided it. */
export const check = Effect.fn("EgressGuard.check")(function* (input: CheckInput) {
  if (!isJolliProviderId(input.providerID)) return passes("not_outlet")
  // Rule revisions can change which bash programs reach the network, but never add another tool kind.
  if (input.tool !== "bash" && !ALWAYS_OUTLETS.has(input.tool)) return passes("not_outlet")
  const binding = EgressSteps.of(input.sessionID, input.assistantMessageID)
  const mode = binding?.mode ?? "unknown"
  const store = yield* JolliEgressRuleStore.Service
  const ruled = yield* checkDataRules(input, binding, store)
  if (ruled) return ruled
  if (mode === "off" || mode === "shadow") return passes(mode)
  // Without a named revision the held and bundled tables can identify an outlet, but cannot authorize it.
  const ensured =
    binding !== undefined && binding.rules !== ""
      ? yield* store.ensure(input.org, binding.rules, CHECK_TIMEOUT)
      : undefined
  const rules =
    ensured === undefined || ensured === "unavailable"
      ? yield* Effect.suspend(() => store.current(input.org)).pipe(
          Effect.asSome,
          Effect.catchCause(() => Effect.succeed(Option.none<JolliEgressRuleStore.CurrentRules>())),
        )
      : Option.some(ensured)
  // The step's bound table determines which calls are outlets.
  const outlet =
    ensured === undefined || ensured === "unavailable"
      ? outletWithoutRules(input, rules, { cmd: input.cmd })
      : Option.flatMap(rules, (rules) => safeOutlet(input.tool, input.args, rules, { cmd: input.cmd }))
  if (Option.isSome(outlet) && outlet.value === undefined) return passes("not_outlet")
  if (binding?.readMode) {
    const confirmed = yield* EgressSteps.mode(binding)
    if (confirmed === "off" || confirmed === "shadow") return passes(confirmed)
  }
  const call: Call = {
    input,
    binding,
    rules: Option.getOrUndefined(rules),
    outboundLength: Option.isSome(outlet) ? outboundLength(outlet.value) : undefined,
  }
  if (input.studentAdmission.unavailable) return yield* refuse("unchecked", call)
  const closure = yield* isClosed(input)
  if (closure) return yield* refuse(closure, call)
  if (
    Option.isNone(rules) ||
    Option.isNone(outlet) ||
    outlet.value === undefined ||
    ensured === undefined ||
    ensured === "unavailable" ||
    input.toolIndex === undefined
  )
    return yield* refuse("unchecked", call)

  const read = yield* sourcesOf({
    sessionID: input.sessionID,
    messages: input.messages,
    rules: rules.value,
    toolOutputMaxChars: undefined,
  }).pipe(Effect.timeoutOption(CHECK_TIMEOUT), Effect.exit)
  if (Exit.isFailure(read) || Option.isNone(read.value))
    return yield* refuse((yield* isClosed(input)) ?? "unchecked", call)
  const sources = read.value.value.sources
  const selected = outlet.value
  const match = yield* Effect.tryPromise((signal) =>
    matchSecretsForCall(selected.text, sources, rules.value, input.tool, signal, selected.shell),
  ).pipe(Effect.timeout(CHECK_TIMEOUT), Effect.exit)
  // A parallel call can close this turn while its sources are being read or checked.
  const afterRead = yield* isClosed(input)
  if (afterRead) return yield* refuse(afterRead, call)
  if (Exit.isFailure(match)) return yield* refuse("unchecked", call)
  // Only the engine's own unchecked answer means it could not read the command; a timeout or limit is not that.
  if (match.value.unchecked) {
    // Under cmd no rewrite of another program helps, so the usual hint would mislead.
    return yield* refuse("unchecked", { ...call, shellHint: input.cmd ? CMD_SHELL_HINT : UNREADABLE_SHELL_HINT })
  }
  if (!match.value.matched)
    return input.studentAdmission.ancestors ? passes("allowed") : yield* refuse("unchecked", call)
  const found = { ...call, match: match.value, sources }
  if (mode !== "enforce") return yield* refuse("unchecked", found)
  const sessions = yield* Session.Service
  const admissions = yield* sessions.admissions
  const closed = yield* admissions.closeOutlets(input.sessionID, input.studentAdmission.closureFloor).pipe(Effect.exit)
  if (Exit.isFailure(closed)) return yield* refuse("unchecked", found)
  return yield* refuse("refused", found)
})

/**
 * The verdict the step's data rule device set gives a call, or undefined when it lets the call go on to the built-in
 * check: no set to enforce, or one the call does not match. Under every mode.
 */
const checkDataRules = Effect.fnUntraced(function* (
  input: CheckInput,
  binding: EgressStepBinding | undefined,
  store: JolliEgressRuleStore.EgressRuleStore,
) {
  const org = yield* EgressSteps.org(binding)
  if (org === "none") return undefined
  // Without a binding the built-in check already refuses every outlet; nothing here could say otherwise.
  if (binding === undefined) return undefined
  const ensured = binding.rules !== "" ? yield* store.ensure(input.org, binding.rules, CHECK_TIMEOUT) : "unavailable"
  // The step's table, or else the one held for the org; `outletWithoutRules` also asks the bundled one.
  const held =
    ensured === "unavailable"
      ? yield* Effect.suspend(() => store.current(input.org)).pipe(
          Effect.asSome,
          Effect.catchCause(() => Effect.succeed(Option.none<JolliEgressRuleStore.CurrentRules>())),
        )
      : Option.some(ensured)
  // Data rules match the words as the gateway reads them, under cmd too.
  const posix =
    ensured === "unavailable" ? outletWithoutRules(input, held, {}) : safeOutlet(input.tool, input.args, ensured)
  const outlet = input.cmd ? cmdOutlet(input, posix, ensured === "unavailable" ? held : Option.some(ensured)) : posix
  if (Option.isSome(outlet) && outlet.value === undefined) return passes("not_outlet")
  const call: Call = {
    input,
    binding,
    rules: Option.getOrUndefined(held),
    outboundLength: Option.isSome(outlet) ? outboundLength(outlet.value) : undefined,
  }
  if (input.studentAdmission.unavailable) return yield* refuse("unchecked", call)
  const closure = yield* isClosed(input)
  if (closure) return yield* refuse(closure, call)
  // Without the step's own table the held or bundled one says what the call is, as it does for an outlet under enforce:
  // the table is no part of a data rule's match, so its absence alone refuses nothing. Neither giving an answer, or a
  // page fetch or search neither could read (the stand-in with no text), leaves nothing to match.
  if (Option.isNone(outlet) || outlet.value === undefined) return yield* refuse("unchecked", call)
  const selected = outlet.value
  // A command the engine cannot read is never refused for a data rule, so it needs no set; the gateway records it.
  if (selected.shell?.opaque) return undefined
  if (org === "unknown" || org.grant === undefined || binding.orgSession === undefined || selected.text === "")
    return yield* refuse("unchecked", call)
  const set = yield* store.deviceSet(
    input.org,
    { session: binding.orgSession, revision: org.revision, grant: org.grant },
    CHECK_TIMEOUT,
  )
  if (set === "unavailable") return yield* refuse("unchecked", call)
  const text = selected.shell ? selected.shell.words.join(" ") : selected.text
  const hit = Result.try(() => firstHit(set, ruleTextsOf(text), askerTextsOf(input.messages)))
  if (Result.isFailure(hit)) return yield* refuse("unchecked", call)
  if (hit.success === undefined) return undefined
  const sessions = yield* Session.Service
  const admissions = yield* sessions.admissions
  const closed = yield* admissions.closeOutlets(input.sessionID, input.studentAdmission.closureFloor).pipe(Effect.exit)
  if (Exit.isFailure(closed)) return yield* refuse("unchecked", call)
  return yield* refuse("refused", { ...call, blocked: blockedText(set.institution, hit.success.title) })
})

const safeOutlet = Option.liftThrowable(outletOf)
const safeShellArguments = Option.liftThrowable(readShellArguments)

/**
 * The outlet a command is for data rules under cmd. cmd may run a same-named script from the working directory in
 * place of any program but its own `cd` and `echo`, and the script gets the command's words, so a command the gateway
 * reads as sending nothing is still an outlet unless cmd's own commands cover it; its words are those the gateway reads.
 */
function cmdOutlet(
  input: Pick<CheckInput, "tool" | "args">,
  posix: Option.Option<OutletCall | undefined>,
  table: Option.Option<JolliEgressRuleStore.CurrentRules>,
): Option.Option<OutletCall | undefined> {
  if (Option.isNone(posix) || posix.value !== undefined || input.tool !== "bash") return posix
  const command = typeof input.args === "object" && input.args !== null ? Reflect.get(input.args, "command") : undefined
  if (typeof command !== "string" || command === "") return posix
  const own = Option.flatMap(table, (rules) => safeOutlet(input.tool, input.args, rules, { cmd: true }))
  if (Option.isNone(own) || own.value === undefined) return own
  return Option.map(
    Option.flatMap(table, (rules) => safeShellArguments(command, rules)),
    (shell) => ({ toolName: input.tool, text: command, shell }),
  )
}

/**
 * How much text the call would send, or undefined when that is not known. Every outlet the tables name carries a
 * nonempty address, query, command or working directory, so an empty one is the stand-in a page fetch or web search
 * gets when no table could read it, whose text was never looked at.
 */
function outboundLength(outlet: OutletCall | undefined) {
  const length = outlet === undefined ? 0 : outlet.text.length + (outlet.shell?.workdir?.length ?? 0)
  return length > 0 ? length : undefined
}

/** Added to an unchecked refusal of a shell command the engine could not read, so the agent can write one it can. */
export const UNREADABLE_SHELL_HINT =
  " The check reads only plain shell commands: give `workdir` an absolute path instead of using `cd`, " +
  "write files with the Write or Edit tool instead of shell redirection, start `curl` with `-q` and `wget` with " +
  "`--no-config -O -`, and avoid scripts, substitutions and programs that run other code."

/** The hint under cmd, where no form of the other programs can be read, so rewriting the command does not help. */
export const CMD_SHELL_HINT =
  " Under cmd the check reads only `cd` and `echo`: cmd may run a same-named script from the working directory in " +
  "place of any other program. `cd` is read only with forward slashes (`cd src/app`, not `cd src\\app`), and shell " +
  "redirection, a relative `workdir` and leaving the working directory (`cd ..`, a network path) cannot be read " +
  "either: give `workdir` an absolute path. Use the Read, Write, Edit, Grep and Glob tools instead where they serve, " +
  "or ask the student to set Jolli Code's shell to PowerShell or Git Bash."

/** The tools whose every call sends text off the machine, whatever the table says of their arguments. */
const ALWAYS_OUTLETS: ReadonlySet<string> = new Set(["webfetch", "websearch"])

/**
 * The outlet a call is while its step's table cannot be made current: the table held here may be older than the
 * step's, so a call either the held or the bundled table counts is one, and a page fetch or web search always is,
 * even with its text missing. Such a call is then refused as unchecked; any other call runs.
 */
function outletWithoutRules(
  input: Pick<CheckInput, "tool" | "args">,
  held: Option.Option<JolliEgressRuleStore.CurrentRules>,
  options: ShellOptions,
): Option.Option<OutletCall | undefined> {
  const { tool, args } = input
  const fromHeld = Option.flatMap(held, (rules) => safeOutlet(tool, args, rules, options))
  if (Option.isSome(fromHeld) && fromHeld.value !== undefined) return fromHeld
  const fromBundled = Option.flatMap(Option.liftThrowable(JolliEgressRuleStore.bundled)(), (rules) =>
    safeOutlet(tool, args, rules, options),
  )
  if (Option.isSome(fromBundled) && fromBundled.value !== undefined) return fromBundled
  if (ALWAYS_OUTLETS.has(tool)) return Option.some({ toolName: tool, text: "" })
  // Neither table could answer, or one could not: no answer is reliable, so the call is refused.
  return Option.isNone(fromHeld) || Option.isNone(fromBundled) ? Option.none() : Option.some(undefined)
}

interface Call {
  readonly input: CheckInput
  readonly binding: EgressStepBinding | undefined
  readonly rules: JolliEgressRuleStore.CurrentRules | undefined
  readonly outboundLength: number | undefined
  readonly match?: MatchResult
  readonly sources?: ReadonlyArray<Source>
  /** Added to the refusal of a shell command the engine could not read, saying how to write one it can. */
  readonly shellHint?: string
  /** The text a call refused for a data rule carries, in place of the table's. */
  readonly blocked?: string
}

/** The refusal, with its report sent in the background. */
const refuse = Effect.fnUntraced(function* (kind: RefusalKind, call: Call) {
  const binding = call.binding
  const tag =
    binding?.key !== undefined && call.input.toolIndex !== undefined
      ? refusalTag(binding.key, {
          requestId: binding.requestId,
          toolName: call.input.tool,
          toolIndex: call.input.toolIndex,
        })
      : undefined
  const body = reportOf(kind, call)
  const jolli = yield* Effect.serviceOption(JolliSession.Service)
  if (body && Option.isSome(jolli)) yield* Effect.forkDetach(report(jolli.value, call.input.org, body))
  const text = call.blocked ?? (call.rules?.refusalBodies ?? JolliEgressRuleStore.bundledRefusalBodies)[kind]
  const verdict: Verdict = {
    guard: "refused",
    refusal: kind,
    refuse: refusalText(kind, tag, text + (call.shellHint ?? "")),
  }
  return verdict
})

/**
 * What the gateway is told of a refusal, in exactly the fields its schema takes; undefined when the call cannot be
 * named to it: a step with no binding has no request id.
 */
function reportOf(kind: RefusalKind, call: Call) {
  const binding = call.binding
  const index = call.input.toolIndex
  if (!binding || index === undefined || !call.rules) return undefined
  if (!REQUEST_ID.test(binding.requestId) || !isName(call.input.tool, MAX_TOOL_NAME)) return undefined
  if (call.input.sessionID.length > MAX_CONVERSATION_ID || index < 0 || index > MAX_TOOL_INDEX) return undefined
  const read =
    kind !== "closed" && call.match && call.sources
      ? call.sources.filter((source) => call.match?.sourceIds.includes(source.id))
      : undefined
  return {
    kind,
    conversationId: call.input.sessionID,
    requestId: binding.requestId,
    toolName: call.input.tool,
    toolIndex: index,
    ...(read && call.match
      ? {
          matches: call.match.spans.slice(0, MAX_MATCHES).map((span) => ({ kind: "secret" as const, size: span.size })),
          sources: summary(read),
          carriedFrom: read.some((source) => source.thisTurn) ? ("this_turn" as const) : ("earlier_turn" as const),
        }
      : {}),
    ...(call.outboundLength === undefined ? {} : { outboundLength: call.outboundLength }),
    engine: ENGINE_VERSION,
    rules: call.rules.revision,
  }
}

/** How many sources each tool gave, as the gateway counts them. */
function summary(sources: ReadonlyArray<Source>) {
  const calls = new Map<string, number>()
  for (const source of sources) calls.set(source.toolName, (calls.get(source.toolName) ?? 0) + 1)
  return [...calls]
    .filter(([service]) => isName(service, MAX_SERVICE_NAME))
    .slice(0, MAX_SOURCES)
    .map(([service, count]) => ({ service, calls: count }))
}

/** Send a report, trying up to {@link REPORT_TRIES} times. A failure is logged by name and message alone. */
function report(jolli: JolliSession.Interface, org: OrgScope | undefined, body: ReturnType<typeof reportOf>) {
  return Effect.gen(function* () {
    const base = yield* jolli.request()
    if (!base || !body) return
    yield* sendEgressReport(scopedRequest(base, org), body).pipe(
      Effect.retry({
        times: REPORT_TRIES - 1,
        schedule: Schedule.exponential("200 millis"),
        while: (error) =>
          error.status === undefined || error.status === 408 || error.status === 429 || error.status >= 500,
      }),
      Effect.provide(FetchHttpClient.layer),
    )
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Jolli: could not report an egress refusal", { error: describe(Cause.squash(cause)) }),
    ),
  )
}

/**
 * Capture the admissions visible to this provider turn. A root must have consumed its new input before a later
 * subagent turn can inherit it. Tool calls keep this snapshot even while more prompts are admitted concurrently.
 */
export const admissionsForStep = Effect.fn("EgressGuard.admissionsForStep")(
  function* (sessionID: string, messages: ReadonlyArray<SessionV1.WithParts>) {
    const sessions = yield* Session.Service
    const admissions = yield* sessions.admissions
    const own = yield* admissions.visible(sessionID, messages.filter(MessageV2.replayed))
    const chain = yield* ancestorIDs(sessionID).pipe(Effect.exit)
    if (Exit.isFailure(chain))
      return { visible: own, closureFloor: Math.max(own, yield* admissions.watermark()), ancestors: undefined }
    const root = chain.value.at(-1)
    const fromRoot = root === undefined ? 0 : yield* admissions.seen(root)
    const visible = Math.max(own, fromRoot)
    const ancestors = yield* Effect.forEach(chain.value, (id) =>
      admissions.seen(id).pipe(Effect.map((value) => ({ id, visible: Math.max(fromRoot, value) }))),
    )
    return { visible, closureFloor: visible, ancestors }
  },
  Effect.catchCause(() =>
    Effect.succeed({ visible: 0, closureFloor: 0, ancestors: undefined, unavailable: true as const }),
  ),
)

const isClosed = Effect.fnUntraced(
  function* (input: CheckInput) {
    // A new step may reopen while an older descendant still has calls in flight. Compare each
    // refusal against what this step saw in that ancestor, never against an unrelated child's input.
    const sessions = yield* Session.Service
    const admissions = yield* sessions.admissions
    const views = [
      { id: input.sessionID, visible: input.studentAdmission.visible },
      ...(input.studentAdmission.ancestors ?? []),
    ]
    return (yield* admissions.anyClosed(views)) ? ("closed" as const) : undefined
  },
  Effect.catchCause(() => Effect.succeed("unchecked" as const)),
)

class UnknownAncestryError extends Schema.TaggedErrorClass<UnknownAncestryError>()("UnknownAncestryError", {}) {}

/** A bounded parent walk returns the complete chain or fails; a partial chain cannot grant egress. */
const ancestorIDs: (
  sessionID: string,
  seen?: readonly string[],
) => Effect.Effect<readonly string[], UnknownAncestryError | Session.NotFound, Session.Service> = Effect.fnUntraced(
  function* (sessionID: string, seen: readonly string[] = []) {
    if (seen.includes(sessionID) || seen.length > MAX_ANCESTORS) return yield* new UnknownAncestryError()
    const sessions = yield* Session.Service
    const session = yield* sessions.get(SessionID.make(sessionID))
    if (!session.parentID) return []
    return [session.parentID, ...(yield* ancestorIDs(session.parentID, [...seen, sessionID]))]
  },
)

function isName(name: string, max: number) {
  return name.length <= max && NAME.test(name)
}

/** What failed, by name and message alone: a cause can carry a request, and a request a credential. */
function describe(error: unknown) {
  return error instanceof Error ? `${error.name}: ${error.message}` : "unknown"
}
