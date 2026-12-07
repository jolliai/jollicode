// Why a course chat cannot start or a prompt cannot be sent yet, decided from plain facts so it reads the same in a
// test as on screen. The order follows the TUI's gate (specs/v2/jolli-tui.md): signed out first, then what the
// catalogue says, then what the draft still lacks.

/** Why a draft has no course to start, as one of the plugin's i18n keys. */
export type GateReason =
  | "gate.signedOut"
  | "gate.loading"
  | "gate.disabled"
  | "gate.unreachable"
  | "gate.noCourses"
  | "gate.noOpenAssistants"
  | "gate.noneStartable"
  | "gate.chooseCourse"

/** Why a send is held back, as one of the plugin's i18n keys. */
export type SendBlock =
  | GateReason
  | "block.untrusted"
  | "block.starting"
  | "block.useStart"
  | "block.startNeedsFolder"
  | "block.courseModel"
  | "block.noCourse"

/** What the catalogue says about the person's courses. */
export type CatalogFacts = {
  readonly signedIn: boolean
  readonly loaded: boolean
  /** `disabled` when the server refuses the catalogue because sign-in is off for it. */
  readonly status: "ok" | "unreachable" | "disabled"
  readonly courses: number
  readonly startable: number
  readonly noOpenAssistants: boolean
}

/** Why a draft cannot choose a course to start, or undefined once it can. */
export function courseGate(input: CatalogFacts): GateReason | undefined {
  if (!input.signedIn) return "gate.signedOut"

  if (!input.loaded) return "gate.loading"

  if (input.status === "disabled") return "gate.disabled"

  if (input.status === "unreachable") return "gate.unreachable"

  if (input.courses === 0) return "gate.noCourses"

  if (input.startable === 0) return input.noOpenAssistants ? "gate.noOpenAssistants" : "gate.noneStartable"

  return undefined
}

/** What a send is checked against. */
export type SendFacts = CatalogFacts & {
  readonly target: "draft" | "session"
  /** Course sessions are on for the composer's directory. */
  readonly sessions: boolean
  readonly shell: boolean
  /** The model belongs to the Jolli integration. */
  readonly jolliModel: boolean
  /** The draft has a course, or the session belongs to one. */
  readonly bound: boolean
  /** The composer can send the person's own input through the local interactive channel. */
  readonly trusted: boolean
  /** The draft's assistant chat is being opened. */
  readonly starting: boolean
  /** The draft's assistant speaks first, so the chat opens with Start, not with a typed prompt. */
  readonly opensConversation: boolean
  /** The draft makes a new worktree, which Start cannot open a chat in until it exists. */
  readonly newWorktree: boolean
}

/** Why a send must wait, or undefined to let it go. */
export function sendBlock(input: SendFacts): SendBlock | undefined {
  if (!input.sessions || input.shell) return undefined

  // As in v1, where course chats are on every chat is a course chat: a session with no course cannot send, and a new
  // one is started to choose a course.
  if (input.target === "session") {
    if (!input.bound) return "block.noCourse"

    if (!input.signedIn) return "gate.signedOut"

    return input.trusted ? undefined : "block.untrusted"
  }

  if (!input.signedIn) return "gate.signedOut"

  if (!input.trusted) return "block.untrusted"

  if (input.starting) return "block.starting"

  if (!input.bound) return courseGate(input) ?? "gate.chooseCourse"

  // The course's grant refuses a model outside it, so a draft never starts a chat that could not send again.
  if (!input.jolliModel) return "block.courseModel"

  if (!input.opensConversation) return undefined

  return input.newWorktree ? "block.startNeedsFolder" : "block.useStart"
}
