import { createResource } from "solid-js"
import { createStore } from "solid-js/store"
import type { Jolli } from "@opencode-ai/schema/jolli"
import type { AssignmentRead, readAssignment } from "@/jolli/assignments"
import { offersTurnIn } from "./dialog-assignment-lines"

/**
 * ONE ASSIGNMENT AS ITS DIALOG SHOWS IT, AND THE TURN-IN MADE FROM WHAT IT SHOWS.
 *
 * ⚠ A TURN-IN SENDS THE CHATS THE STUDENT WAS SHOWN. One that didn't go through is followed by a fresh read, and the
 * next waits for it: something changed since the list was read, and sending the same again would be refused again.
 *
 * ⚠ A READ THAT TAKES THE TURN-IN AWAY ENDS THE CONFIRMATION, which would otherwise come back on its own once the
 * assignment can be turned in again. Why the last one was refused stays until then.
 */
export function createAssignmentView(input: {
  read: () => ReturnType<typeof readAssignment>
  turnIn: (shown: Jolli.Assignment) => Promise<AssignmentRead>
  /** Raised when anything asks for the assignments again. */
  generation: () => number
}) {
  const [state, setState] = createStore<{
    attempt: number
    answer?: AssignmentRead
    confirming: boolean
    turning: boolean
    /** Why the last turn-in didn't go through: in the gateway's words, when it gave any. */
    refusal?: { message?: string }
  }>({ attempt: 0, confirming: false, turning: false })
  /** Reads begun so far, and how many had begun when the standing turn-in was sent. */
  let reads = 0
  let answeredAfter = 0
  const [read] = createResource(
    () => ({ attempt: state.attempt, generation: input.generation() }),
    // Annotated because `info.value` would otherwise make the resource's type refer to itself.
    async (_, info): Promise<Awaited<ReturnType<typeof readAssignment>>> => {
      const begun = ++reads
      const result = await input.read()
      // A failed refresh keeps what is on screen; only a read begun after the turn-in supersedes its answer.
      if (result.status !== "ok") return info.value?.status === "ok" ? info.value : result
      if (begun <= answeredAfter) return result
      setState("answer", undefined)
      if (!offersTurnIn(result.assignment)) {
        setState("confirming", false)
        return result
      }
      if (!state.confirming) setState("refusal", undefined)
      return result
    },
  )
  /** The latest word on the assignment: a turn-in's answer once there is one, else the read's. */
  const current = () => state.answer ?? read.latest ?? { status: "loading" as const }
  const again = () => setState("attempt", (attempt) => attempt + 1)

  return {
    current,
    loaded: () => {
      const now = current()
      return now.status === "ok" ? now.assignment : undefined
    },
    again,
    confirming: () => state.confirming,
    refusal: () => state.refusal,
    turning: () => state.turning,
    /** A turn-in is out, or what the next would send is being read. */
    busy: () => state.turning || read.loading,
    ask: () => setState({ confirming: true, refusal: undefined }),
    cancel: () => setState({ confirming: false, refusal: undefined }),
    async turnIn(shown: Jolli.Assignment) {
      setState({ turning: true, refusal: undefined })
      const issued = reads
      const result = await input.turnIn(shown).finally(() => setState("turning", false))
      if (result.status === "ok") {
        answeredAfter = issued
        setState({ answer: result, confirming: false })
        return
      }
      setState("refusal", { message: result.status === "refused" ? result.message : undefined })
      // Refused, something changed since it was listed. Unanswered, it may have gone through. Either way what stands is
      // read again.
      again()
    },
  }
}
