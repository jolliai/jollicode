// The share panel's rules, ported from v1 `app/src/jolli/session-share.ts` (itself jolliedu's
// `ConversationShareRows.ts`). Core composes who can read a session; only what changes per keystroke is decided here.
import type { Jolli } from "@opencode/schema/jolli"

/** How many rows a picker group draws before the rest must be searched for: a cap on the render, never on the data. */
export const RENDER_CAP = 40

/**
 * The members the picker may still offer. People who already hold a grant are dropped; the class grant takes nobody
 * out, since naming one of them is a grant they keep if the course-wide one is withdrawn.
 */
export function shareCandidates(members: readonly Jolli.ShareMember[], readers: readonly Jolli.SessionReader[]) {
  const taken = new Set(readers.flatMap((reader) => (reader.kind === "person" ? [reader.userId] : [])))

  return members.filter((member) => !taken.has(member.userId))
}

/** The candidates a search matches, by name or by the address a row never draws. */
export function matchCandidates(candidates: readonly Jolli.ShareMember[], query: string) {
  const needle = query.trim().toLowerCase()

  if (!needle) return candidates

  return candidates.filter(
    (candidate) => candidate.name.toLowerCase().includes(needle) || !!candidate.detail?.toLowerCase().includes(needle),
  )
}

/**
 * A write's answer, folded into what the panel holds. Only `ok` replaces the readers, and whole: the server composed
 * them. The roster and class size stay the read's, since writes do not carry them.
 */
export function applyWrite(current: Jolli.SessionShare, write: Jolli.SessionShare): Jolli.SessionShare {
  if (write.status === "ok")
    return { ...current, status: "ok", courseId: write.courseId, courseCode: write.courseCode, readers: write.readers }

  if (write.status === "unsynced") return { ...current, status: "unsynced" }

  return current
}

/** Why a write did not land, or nothing when it did. An unreachable gateway is the generic sentence. */
export function writeRefusal(write: Jolli.SessionShare): Jolli.ShareRefusal | undefined {
  if (write.status === "ok" || write.status === "unsynced") return undefined

  return write.refusal ?? "unknown"
}

/**
 * What the picker can offer, or why it cannot. Only one of the three ways to have nobody to offer means everyone can
 * already read the session: an unreadable roster and a course with nobody else in it leave the list empty too.
 */
export function pickerState(share: Jolli.SessionShare, candidates: readonly Jolli.ShareMember[]) {
  if (candidates.length > 0) return "pick" as const

  if (share.roster === "unavailable") return "roster-unavailable" as const

  if (share.members.length === 0) return "nobody-else" as const

  return "exhausted" as const
}
