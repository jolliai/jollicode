export * as ProjectTrustPrompt from "./project-trust-prompt.js"

type State = "plain" | "restricted" | "trusted"

export interface Info {
  /** False where the user cannot trust projects. */
  readonly available: boolean
  /** How the open project runs. */
  readonly active: State
  /** What the files of the project are now. */
  readonly state: State
  readonly declined: boolean
  readonly fingerprint?: string
  /** Why the files or the saved decision could not be read. */
  readonly problem?: { readonly reason: string }
}

/** A server that is older than project trust answers with something else, or with a page. */
export function supported(value: unknown): value is Info {
  if (typeof value !== "object" || value === null) return false
  return "available" in value && typeof value.available === "boolean" && "items" in value && Array.isArray(value.items)
}

export type View = "unavailable" | "problem" | "question" | "pending" | "trusted" | "reopen" | "plain"

/** What there is to say about a project, and so what the user can do about it. */
export function view(info: Info): View {
  if (!info.available) return "unavailable"
  if (info.state === "restricted") return info.fingerprint && !info.problem ? "question" : "problem"
  if (info.state === info.active) return info.state
  // The files allow more than the open project does, so it has to be opened again.
  return info.state === "trusted" ? "pending" : "reopen"
}

/** Whether to show that the project does not run everything it brings. */
export function marked(info: Info) {
  if (info.active === "trusted" && info.problem?.reason === "database") return false
  return info.available && (info.active === "restricted" || info.state === "restricted")
}

/**
 * When a window asks about a project by itself: once each time the project is loaded, and not about content that the
 * user already dismissed or stopped trusting. Content that changes while the project is open only updates the list.
 */
export function create() {
  const considered = new Set<string>()
  const dismissed = new Set<string>()
  const key = (directory: string, fingerprint: string) => `${directory}\0${fingerprint}`

  return {
    ask(directory: string, info: Info) {
      // Not known yet whether there is anything to ask.
      if (info.problem?.reason === "database" || considered.has(directory)) return false
      considered.add(directory)
      if (view(info) !== "question" || info.active !== "restricted" || info.declined || !info.fingerprint) return false
      return !dismissed.has(key(directory, info.fingerprint))
    },
    /** The project was loaded again. */
    loaded(directory: string) {
      considered.delete(directory)
    },
    /** The user closed the question or stopped trusting this content. */
    dismissed(directory: string, fingerprint: string) {
      dismissed.add(key(directory, fingerprint))
    },
    /** Another dialog took the place of the question before the user could answer. */
    replaced(directory: string) {
      considered.delete(directory)
    },
  }
}
