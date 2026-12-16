import { describe, expect, test } from "bun:test"
import { Schema } from "effect"
import { CourseSkillName } from "../src/course-skill-name.js"
import { EventManifest } from "../src/event-manifest.js"
import { Jolli } from "../src/index.js"
import { JolliGroupChat } from "../src/jolli-group-chat.js"
import { JolliGroupChatEvent } from "../src/jolli-group-chat-event.js"

describe("Jolli contracts", () => {
  test("course start owns bindings and rejects native mutation and task fields", () => {
    const payload = { courseId: "7", assistantId: "9" }
    expect(Schema.encodeSync(Jolli.StartPayload)({ ...payload, id: undefined })).toEqual(payload)
    for (const excess of [
      { metadata: { jolli: {} } },
      { permissions: [] },
      { parentID: "ses_parent" },
      { assignmentId: "1", partId: "2" },
    ]) {
      expect(
        Schema.decodeUnknownResult(Jolli.StartPayload, { onExcessProperty: "error" })({ ...payload, ...excess })._tag,
      ).toBe("Failure")
    }
    expect(Schema.decodeUnknownSync(Jolli.StartPayload)(payload)).toEqual(payload)
  })

  test("session state distinguishes an opened session without an opener from one never opened", () => {
    expect(Schema.encodeSync(Jolli.SessionState)({ opened: false, opener: undefined })).toEqual({ opened: false })
    expect(Schema.decodeUnknownSync(Jolli.SessionState)({ opened: true })).toEqual({ opened: true })
    expect(Schema.decodeUnknownSync(Jolli.SessionState)({ opened: true, opener: "Welcome" })).toEqual({
      opened: true,
      opener: "Welcome",
    })
  })

  test("keeps old catalogues readable without optional identity and organization fields", () => {
    const course = {
      id: "7",
      code: "CS 101",
      title: "Programming",
      kind: "code",
      accent: 1,
      assistantIds: ["12"],
      status: "published",
      entryState: "open",
      endsOn: null,
    } as const
    const catalogue = { status: "ok", courses: [course], assistants: [], modelTiers: {} } as const
    const decoded = Schema.decodeUnknownSync(Jolli.Catalog)(catalogue)

    expect(decoded).toEqual(catalogue)
    expect(
      Schema.encodeSync(Jolli.Catalog)({
        ...decoded,
        viewer: undefined,
        account: undefined,
        courses: decoded.courses.map((item) => ({
          ...item,
          description: undefined,
          isStaff: undefined,
          org: undefined,
        })),
      }),
    ).toEqual(catalogue)
    expect(() => Schema.decodeUnknownSync(Jolli.Catalog)({ ...catalogue, viewer: null })).toThrow()
  })

  test("preserves non-agent assignment tasks, explicit false, and absent legacy submission fields", () => {
    const legacy = {
      partId: "file-part",
      title: "Task 2",
      name: "File upload",
      assistantId: null,
      assistantBlurb: null,
      place: "web",
      handedInAt: null,
      handedInSessionID: null,
      owed: true,
      local: null,
      elsewhere: false,
    } as const
    const decoded = Schema.decodeUnknownSync(Jolli.AssignmentTask)(legacy)

    expect(
      Schema.encodeSync(Jolli.AssignmentTask)({ ...decoded, completionKind: undefined, optional: undefined }),
    ).toEqual(legacy)
    const current = {
      ...decoded,
      requiresExplicitSubmit: false,
      completionKind: "participation" as const,
      optional: true,
      workBlocked: false,
      orderWait: { taskId: 3, taskName: "Earlier task" },
    }
    expect(Schema.encodeSync(Jolli.AssignmentTask)(Schema.decodeUnknownSync(Jolli.AssignmentTask)(current))).toEqual(
      current,
    )
    expect(() => Schema.decodeUnknownSync(Jolli.AssignmentTask)({ ...legacy, optional: null })).toThrow()
  })

  test("preserves the established organization-scoped chat ID grammar", () => {
    for (const id of ["a:b:x", "tenant-1:org_2:chat_-", `a:b:${"x".repeat(200)}`])
      expect(String(Schema.decodeUnknownSync(Jolli.GroupChatID)(id))).toBe(id)
    for (const id of ["chat", "a:b:", "a:b:c:d", ":b:c", "_a:b:c", "a:b:x/y", `a:b:${"x".repeat(201)}`])
      expect(() => Schema.decodeUnknownSync(Jolli.GroupChatID)(id)).toThrow()
  })

  test("keeps nullable chat fields distinct from omitted optional properties and requires JSON payloads", () => {
    const message = {
      kind: "message",
      id: 1,
      seq: 2,
      turnId: 3,
      role: "student",
      content: "hello",
      timestamp: "2026-12-02T00:00:00Z",
      payload: null,
    } as const
    const decoded = Schema.decodeUnknownSync(Jolli.ChatMessage)(message)
    expect(Schema.encodeSync(Jolli.ChatMessage)({ ...decoded, incomplete: undefined, authorId: undefined })).toEqual(
      message,
    )
    expect(Schema.decodeUnknownSync(Jolli.ChatPerson)({ userId: 1, name: "Teacher", role: "new-role" }).role).toBe(
      "new-role",
    )
    expect(Schema.encodeSync(Jolli.ChatPerson)({ userId: 1, name: "Teacher", role: null, picture: undefined })).toEqual(
      {
        userId: 1,
        name: "Teacher",
        role: null,
      },
    )
    expect(() => Schema.decodeUnknownSync(Jolli.ChatMessage)({ ...message, payload: { secret: 1n } })).toThrow()
    expect(Schema.encodeSync(Jolli.GroupChatFeatures)({ input: false, readAloud: true, composer: undefined })).toEqual({
      input: false,
      readAloud: true,
    })
  })

  test("does not accept a client-selected chat source or encode absent target fields as null", () => {
    const decoded = Schema.decodeUnknownSync(Jolli.GroupChatPost)({
      message: "hello",
      clientRequestId: "request-1",
      source: "spoofed-client-source",
    })
    expect(decoded).toEqual({ message: "hello", clientRequestId: "request-1" })
    expect(Schema.encodeSync(Jolli.GroupChatTarget)({ assistantId: undefined })).toEqual({})
    expect(() => Schema.decodeUnknownSync(Jolli.GroupChatTarget)({ assistantId: null })).toThrow()
    expect(
      Schema.encodeSync(Jolli.GroupChatAnswer)({
        status: "refused",
        code: "future-refusal",
        httpStatus: 403,
        chat: undefined,
      }),
    ).toEqual({ status: "refused", code: "future-refusal", httpStatus: 403 })
  })

  test("validates positive safe snapshot IDs while keeping instruction bodies outside the public reference", () => {
    const reference = {
      type: "course_skill_ref",
      messageId: Number.MAX_SAFE_INTEGER,
      skillId: 1,
      name: "Planning",
      command: "plan",
      toolCallId: "call-1",
    } as const
    expect(Schema.decodeUnknownSync(Jolli.CourseSkillReference)({ ...reference, instructions: "private" })).toEqual(
      reference,
    )
    for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1"])
      expect(() => Schema.decodeUnknownSync(Jolli.CourseSkillReference)({ ...reference, messageId: value })).toThrow()
    expect(CourseSkillName.nameOf("plan")).toBe("course:plan")
    expect(CourseSkillName.isCourse("course:plan")).toBe(true)
    expect(CourseSkillName.isCourse("Course:plan")).toBe(false)
  })

  test("uses one canonical group-chat contract through both entrypoints", () => {
    expect(Jolli.GroupChat).toBe(JolliGroupChat.GroupChat)
    expect(Jolli.GroupChatID).toBe(JolliGroupChat.GroupChatID)
    expect(Jolli.Reference).toBe(JolliGroupChat.Reference)
    expect(Jolli.GroupChatAnswer).toBe(JolliGroupChat.GroupChatAnswer)
    const identifiers = [
      Jolli.CourseSkillReference,
      Jolli.StartPayload,
      Jolli.StartResult,
      Jolli.SessionState,
      Jolli.Course,
      Jolli.Viewer,
      Jolli.Catalog,
      Jolli.AssignmentTask,
      Jolli.GroupChat,
      Jolli.GroupChatID,
      Jolli.ChatPerson,
      Jolli.ChatAlias,
      Jolli.ChatAssistant,
      Jolli.ChatTurn,
      Jolli.Reference,
      Jolli.GroupChatAction,
      Jolli.GroupChatAnswer,
      Jolli.SharedSessionID,
      Jolli.SharedSessionRead,
      Jolli.AssignmentChat,
      Jolli.AssignmentSharedCard,
    ].map((schema) => schema.ast.annotations?.identifier ?? schema.ast.checks?.at(-1)?.annotations?.identifier)
    expect(identifiers.every((identifier) => typeof identifier === "string")).toBe(true)
    expect(new Set(identifiers).size).toBe(identifiers.length)
  })

  test("keeps group-chat event payloads canonical without registering a current protocol event", () => {
    expect(
      Schema.encodeSync(JolliGroupChatEvent.Event.Answer.data)({
        chatID: "a:b:chat",
        type: "text",
        content: "hello",
        seq: undefined,
        reset: false,
      }),
    ).toEqual({ chatID: "a:b:chat", type: "text", content: "hello", reset: false })
    expect(Schema.encodeSync(JolliGroupChatEvent.Event.Reset.data)({ sameAccount: undefined })).toEqual({})
    for (const definition of JolliGroupChatEvent.Event.Definitions) {
      expect(definition.durability).toBe("ephemeral")
      expect(EventManifest.Latest.has(definition.type)).toBe(false)
      expect(EventManifest.Server.has(definition.type)).toBe(false)
    }
  })
})
