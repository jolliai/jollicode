import { JolliSources } from "@opencode/jolli/sources"
import type { MountedSession, Plugin } from "@opencode/plugin/gui"
import { BuiltinSlot } from "@opencode/plugin/gui/builtin"
import type { Entry } from "@opencode/plugin/gui/host"
import definition from "./index"
import AnswerSources from "./sources"

export function mountSources(
  mount: (input: { definitions: readonly Entry[] }) => { release(): void; unmount(): void },
) {
  const setup: Plugin.Setup<typeof definition> = (ctx) => {
    const worksheet = new URL("/learn/1/assignments/5", location.origin).href

    const evidence: JolliSources.Evidence[] = [
      {
        kind: "material",
        materialId: "5",
        assignment: { courseId: 1 },
        title: "Pointers lab",
        text: "Instructions",
        url: worksheet,
      },
      {
        kind: "student_work",
        courseId: 1,
        assignmentId: 5,
        taskId: 9,
        category: "submission",
        sourceId: "work",
        title: "My solution",
        text: "Submitted",
        url: worksheet + "#task-9",
      },
      {
        kind: "student_work",
        courseId: 1,
        assignmentId: 5,
        taskId: 9,
        category: "feedback",
        sourceId: "note",
        title: "Review notes",
        text: "Reviewed",
        url: worksheet + "#feedback-9",
      },
    ]

    const sources = JolliSources.selectedSources(
      ["s1", "s2", "s3", "s1", "unavailable"],
      evidence.map((item, index) => ({ ref: "s" + (index + 1), evidence: item })),
    )

    const messages = [
      { type: "user", text: "Explain the feedback" },
      { type: "assistant", id: "answer" },
      { type: "user", text: "Earlier work" },
      { type: "assistant", id: "old" },
    ]

    // SAFETY: the Sources tab uses only the connected state, session messages, event listener and answers RPC.
    // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- see SAFETY above
    const session = {
      id: "fixture",
      location: { directory: "/workspace" },
      server: {
        connected: true,
        data: { session: { message: { list: () => messages }, status: () => "idle" }, listen: () => () => {} },
        client: {
          rpc: {
            call: async ({
              rpcID,
              method,
              input,
            }: {
              rpcID: string
              method: string
              input: { messageIDs: string[] }
            }) => {
              if (rpcID !== "jolli.course-sources" || method !== "answers") throw new Error("Unexpected source request")

              return {
                output: input.messageIDs.map((messageID) => ({
                  messageID,
                  answer: { sources: messageID === "answer" ? sources : [] },
                })),
              }
            },
          },
        },
      },
    } as unknown as MountedSession

    const context = {
      ...ctx,
      system: {
        ...ctx.system,
        openExternal: (url: string) => {
          window.open(url, "_blank", "noopener")
        },
      },
    }

    ctx.add(BuiltinSlot, {
      at: "window.bottom",
      render: () => (
        <div data-testid="answer-sources">
          <AnswerSources ctx={context} session={session} />
        </div>
      ),
    })
  }

  const host = mount({
    definitions: [{ ...definition, id: "jolli-sources-fixture", windowEntry: async () => ({ default: setup }) }],
  })

  host.release()

  return host
}
