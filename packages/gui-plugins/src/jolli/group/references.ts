import { Option, Schema } from "effect"
import type { Jolli } from "@opencode/schema/jolli"
import type { GroupContext, GroupMessage } from "./types"

const id = Schema.Int.check(Schema.isGreaterThan(0))

const Source = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("web"), url: Schema.String, title: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("material"),
    id,
    title: Schema.String,
    studentAccess: Schema.optionalKey(Schema.String),
    unavailable: Schema.optionalKey(Schema.Boolean),
    replacedBy: Schema.optionalKey(id),
    sourceUrl: Schema.optionalKey(Schema.String),
    assignment: Schema.optionalKey(Schema.Struct({ courseId: id })),
  }),
  Schema.Struct({ kind: Schema.Literal("student_work"), courseId: id, assignmentId: id, title: Schema.String }),
])

const Material = Schema.Struct({ materialId: id, title: Schema.String })

const Attachment = Schema.Struct({
  attachmentId: id,
  filename: Schema.String,
  mimeType: Schema.optionalKey(Schema.String),
})

const Artifact = Schema.Struct({ id: Schema.String, title: Schema.optionalKey(Schema.String) })

const Payload = Schema.decodeUnknownOption(
  Schema.Struct({
    answerSources: Schema.optionalKey(Schema.Array(Schema.Unknown)),
    pinnedMaterials: Schema.optionalKey(Schema.Array(Schema.Unknown)),
    attachments: Schema.optionalKey(Schema.Array(Schema.Unknown)),
    studioArtifact: Schema.optionalKey(Schema.Unknown),
  }),
)

function items<S extends Schema.Decoder<unknown>>(schema: S, array: readonly unknown[] | undefined): S["Type"][] {
  const decode = Schema.decodeUnknownOption(schema)

  return array?.flatMap((value) => Option.toArray(decode(value))) ?? []
}

export function messageResources(message: GroupMessage) {
  const payload = Option.getOrUndefined(Payload(message.payload))

  return {
    attachments: items(Attachment, payload?.attachments),
    materials: items(Material, payload?.pinnedMaterials),
    artifact: Option.getOrUndefined(Schema.decodeUnknownOption(Artifact)(payload?.studioArtifact)),
  }
}

/** Answer sources belong to the last completed assistant message of each turn. */
export function answerSources(messages: readonly GroupMessage[]) {
  const turns = new Map<number, { message: GroupMessage; sources: readonly (typeof Source.Type)[] }>()

  for (const message of messages) {
    if (message.role !== "assistant" || !message.content.trim()) continue
    const provided = Option.getOrUndefined(Payload(message.payload))?.answerSources
    const sources = provided ? items(Source, provided) : (turns.get(message.turnId)?.sources ?? [])

    turns.set(message.turnId, { message, sources })
  }

  return new Map(
    Array.from(turns.values()).flatMap(({ message, sources }) =>
      message.incomplete || message.content.startsWith("[ERROR]") ? [] : [[message.id, sources] as const],
    ),
  )
}

export function referenceSource(source: typeof Source.Type, staff: boolean): Jolli.Reference | undefined {
  if (source.kind === "web") return

  if (source.kind === "student_work")
    return { kind: "assignment", courseId: source.courseId, assignmentId: source.assignmentId, staffView: staff }

  if (source.assignment)
    return { kind: "assignment", courseId: source.assignment.courseId, assignmentId: source.id, staffView: staff }

  if (source.unavailable) return source.replacedBy ? { kind: "material", materialId: source.replacedBy } : undefined

  if (staff || source.studentAccess === "download") return { kind: "material", materialId: source.id }
}

export function externalReference(value: string | undefined) {
  if (!value || !URL.canParse(value)) return
  const url = new URL(value)

  if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) return url.href
}

export function confirmExternal(ctx: GroupContext, address: string) {
  const url = externalReference(address)

  if (!url) return

  return ctx.dialogs
    .confirm({
      title: ctx.t("groupChat.external"),
      description: url,
      confirm: ctx.t("groupChat.open"),
      cancel: ctx.t("groupChat.close"),
    })
    .then((yes) => {
      if (yes && !ctx.signal.aborted) return ctx.system.openExternal(url)
    })
}
