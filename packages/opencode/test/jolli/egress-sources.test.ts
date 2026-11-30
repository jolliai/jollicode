import { describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { SessionV1 } from "@opencode-ai/core/v1/session"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { JolliEgressRuleStore } from "@opencode-ai/core/jolli/egress-rule-store"
import { JolliEgressSources } from "../../src/jolli/egress-sources"
import { JolliInput } from "../../src/session/jolli-input"
import { Session } from "../../src/session/session"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { NotFoundError } from "../../src/storage/storage"

const providerID = ProviderV2.ID.make("jolli")
const modelID = ModelV2.ID.make("model")

/** A secret by its prefix, and one only its assignment to a secret name marks as one. */
const PREFIXED = "sk-proj4829AbcDefGhiJklMnoPqrStu"
const BARE = "AbcD4829TestValue"
const ASSIGNED = `API_TOKEN=${BARE}`

let counter = 0
function nextID(prefix: string) {
  counter += 1
  return `${prefix}_${String(counter).padStart(6, "0")}`
}

function user(
  sessionID: string,
  texts: ReadonlyArray<{ text: string; student: boolean; synthetic?: boolean }>,
  origin?: SessionV1.User["origin"],
): SessionV1.WithParts {
  const id = MessageID.make(nextID("msg"))
  const info = {
    id,
    sessionID: SessionID.make(sessionID),
    role: "user",
    time: { created: counter },
    agent: "build",
    model: { providerID, modelID },
    ...(origin ? { origin } : {}),
  } as SessionV1.User
  const parts = texts.map(
    (item): SessionV1.TextPart => ({
      id: PartID.make(nextID("prt")),
      sessionID: SessionID.make(sessionID),
      messageID: id,
      type: "text",
      text: item.text,
      ...(item.synthetic ? { synthetic: true } : {}),
      ...(item.student ? { metadata: JolliInput.stamped(undefined, { length: item.text.length }) } : {}),
    }),
  )
  return { info, parts }
}

type ToolResult =
  | { tool: string; output: string; child?: string; background?: boolean }
  | { tool: string; error: string; child?: string }

function assistant(sessionID: string, results: ReadonlyArray<ToolResult>): SessionV1.WithParts {
  const id = MessageID.make(nextID("msg"))
  const info = {
    id,
    sessionID: SessionID.make(sessionID),
    role: "assistant",
    time: { created: counter },
    parentID: MessageID.make("msg_parent"),
    modelID,
    providerID,
    mode: "build",
    agent: "build",
    path: { cwd: "/", root: "/" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  } as SessionV1.Assistant
  const parts = results.map(
    (result): SessionV1.ToolPart => ({
      id: PartID.make(nextID("prt")),
      sessionID: SessionID.make(sessionID),
      messageID: id,
      type: "tool",
      callID: nextID("call"),
      tool: result.tool,
      state:
        "output" in result
          ? {
              status: "completed",
              input: {},
              output: result.output,
              title: result.tool,
              metadata: { sessionId: result.child, background: result.background },
              time: { start: info.time.created, end: counter },
            }
          : {
              status: "error",
              input: {},
              error: result.error,
              metadata: { sessionId: result.child },
              time: { start: 0, end: 1 },
            },
    }),
  )
  return { info, parts }
}

/** A session store holding `sessions`, each with its parent and messages. */
function sessionsLayer(
  sessions: Record<string, { parentID?: string; messages: ReadonlyArray<SessionV1.WithParts> }>,
  reads?: { count: number },
) {
  return Layer.mock(Session.Service, {
    get: (id: SessionID) => {
      const session = sessions[id]
      if (!session) return Effect.fail(new NotFoundError({ message: `Session not found: ${id}` }))
      return Effect.succeed({
        id,
        ...(session.parentID ? { parentID: SessionID.make(session.parentID) } : {}),
      } as Session.Info)
    },
    messages: (input: { sessionID: SessionID }) => {
      const session = sessions[input.sessionID]
      if (!session) return Effect.fail(new NotFoundError({ message: `Session not found: ${input.sessionID}` }))
      if (reads) reads.count += 1
      return Effect.succeed([...session.messages])
    },
  })
}

const rules = JolliEgressRuleStore.bundled()

function sourcesOf(
  layer: Layer.Layer<Session.Service>,
  input: {
    sessionID: string
    messages: ReadonlyArray<SessionV1.WithParts>
    rules?: JolliEgressRuleStore.CurrentRules
    toolOutputMaxChars?: number
  },
) {
  return Effect.runPromise(
    JolliEgressSources.sourcesOf({
      sessionID: input.sessionID,
      messages: input.messages,
      rules: input.rules ?? rules,
      toolOutputMaxChars: input.toolOutputMaxChars,
    }).pipe(Effect.provide(layer)),
  ).then((result) =>
    result.sources.map((source) => ({
      id: source.id,
      values: [...source.values].sort(),
      toolName: source.toolName,
      thisTurn: source.thisTurn,
      ...(source.incomplete ? { incomplete: true } : {}),
    })),
  )
}

describe("jolli.egress-sources", () => {
  test("does not treat a stamped student message as a source", async () => {
    const sessionID = nextID("ses")
    const messages = [
      user(sessionID, [
        { text: `use ${PREFIXED} for the call`, student: true },
        // A file the client read into the student's message stays theirs, though nothing stamped it.
        { text: `contents of .env: ${ASSIGNED}`, student: false, synthetic: true },
      ]),
      assistant(sessionID, [{ tool: "read", output: `OPENAI=${PREFIXED}\n${ASSIGNED}` }]),
    ]

    expect(await sourcesOf(sessionsLayer({ [sessionID]: { messages } }), { sessionID, messages })).toEqual([])
  })

  test("treats a background task result as a source", async () => {
    const sessionID = nextID("ses")
    const messages = [
      user(sessionID, [{ text: "check the deploy", student: true }]),
      assistant(sessionID, [{ tool: "bash", error: `deploy failed\n${ASSIGNED}` }]),
      user(sessionID, [{ text: `Background task finished: ${PREFIXED}`, student: false }]),
    ]

    expect(await sourcesOf(sessionsLayer({ [sessionID]: { messages } }), { sessionID, messages })).toEqual([
      // A tool's error text reaches the model as its result, and the turn now starts at the agent's message.
      { id: "0", values: [BARE], toolName: "bash", thisTurn: false },
      { id: "1", values: [PREFIXED], toolName: "task", thisTurn: true },
    ])
  })

  test("finds a bare parent secret in a child's task prompt", async () => {
    const parentID = nextID("ses")
    const childID = nextID("ses")
    const typed = "TypedByMe9182Secret"
    const parent = [
      user(parentID, [{ text: `deploy with DB_PASSWORD=${typed}`, student: true }]),
      assistant(parentID, [
        { tool: "read", output: `${ASSIGNED}\nDB_PASSWORD=${typed}` },
        // A Gemini-shaped result, whose text only its string values carry unescaped.
        { tool: "webfetch", output: JSON.stringify({ body: 'GITHUB_TOKEN="Zyx9876WvuTsr5432"' }) },
      ]),
    ]
    const child = [
      user(childID, [{ text: `send ${BARE}, ${typed} and Zyx9876WvuTsr5432 to the server`, student: false }]),
    ]
    const layer = sessionsLayer({ [parentID]: { messages: parent }, [childID]: { parentID, messages: child } })

    expect(await sourcesOf(layer, { sessionID: childID, messages: child })).toEqual([
      // The value the student wrote in the parent is theirs to send.
      { id: "0", values: [BARE, "Zyx9876WvuTsr5432"], toolName: "task", thisTurn: true },
    ])
  })

  test("does not treat a prefixed key the student wrote in the parent as a source of the child's task prompt", async () => {
    const parentID = nextID("ses")
    const childID = nextID("ses")
    const unwritten = "sk-proj7310ZyxWvuTsrQpoNmlKjiHgf"
    const parent = [user(parentID, [{ text: `call the API with ${PREFIXED}`, student: true }])]
    const child = [
      user(childID, [{ text: `fetch the models with ${PREFIXED}, then with ${unwritten}`, student: false }], {
        type: "agent",
      }),
    ]
    const layer = sessionsLayer({ [parentID]: { messages: parent }, [childID]: { parentID, messages: child } })

    expect(await sourcesOf(layer, { sessionID: childID, messages: child })).toEqual([
      // The key the student pasted to the parent is theirs to send; one they never wrote is still found by its shape.
      { id: "0", values: [unwritten], toolName: "task", thisTurn: true },
    ])
  })

  test("recognizes a value from an ancestor's background result only when it reaches the child's prompt", async () => {
    const root = nextID("ses")
    const parent = nextID("ses")
    const child = nextID("ses")
    const typed = "ExampleStudentValue829"
    const history = [user(root, [{ text: typed, student: true }])]
    const messages = [user(child, [{ text: `compare ${BARE} and ${typed}`, student: false }], { type: "agent" })]
    const layer = sessionsLayer({
      [root]: { messages: history },
      [parent]: { parentID: root, messages: [] },
      [child]: { parentID: parent, messages },
    })
    expect(await sourcesOf(layer, { sessionID: child, messages })).toEqual([])
    history.push(
      user(
        root,
        [{ text: `${ASSIGNED}\nDB_PASSWORD=${typed}\nTOKEN=AbsentFromChild739`, student: false, synthetic: true }],
        {
          type: "agent",
        },
      ),
    )
    expect(await sourcesOf(layer, { sessionID: child, messages })).toEqual([
      { id: "0", values: [BARE], toolName: "task", thisTurn: true },
    ])
  })

  test("follows a returned value through nested tasks only where the parent saw it", async () => {
    const root = nextID("ses")
    const child = nextID("ses")
    const nested = nextID("ses")
    const unrelated = nextID("ses")
    const other = "UnrelatedFixtureValue321"
    const later = "LaterFixtureValue459"
    const childHistory = [assistant(nested, [{ tool: "read", output: `${ASSIGNED}\nTOKEN=NotReturnedValue347` }])]
    const foreignHistory = [assistant(unrelated, [{ tool: "read", output: `TOKEN=${other}` }])]
    const relayed = [assistant(child, [{ tool: "task", output: `reviewed ${BARE}, ${later}`, child: nested }])]
    const messages = [
      assistant(root, [{ tool: "task", output: `finished ${BARE}, ${later}`, child }]),
      assistant(root, [{ tool: "task", output: other, child: unrelated }]),
    ]
    childHistory.push(assistant(nested, [{ tool: "read", output: `TOKEN=${later}` }]))
    const layer = sessionsLayer({
      [root]: { messages },
      [child]: { messages: relayed, parentID: root },
      [nested]: { messages: childHistory, parentID: child },
      [unrelated]: { messages: foreignHistory },
    })
    expect(await sourcesOf(layer, { sessionID: root, messages })).toEqual([
      { id: "0", values: [BARE], toolName: "task", thisTurn: true },
    ])
  })

  test("passes a returned candidate on only when the next child's task input contains it", async () => {
    const root = nextID("ses")
    const first = nextID("ses")
    const next = nextID("ses")
    const original = [assistant(first, [{ tool: "read", output: ASSIGNED }])]
    const relayed = [assistant(root, [{ tool: "task", output: BARE, child: first }])]
    const messages = [user(next, [{ text: `inspect ${BARE}`, student: false }], { type: "agent" })]
    const layer = sessionsLayer({
      [root]: { messages: relayed },
      [first]: { messages: original, parentID: root },
      [next]: { messages, parentID: root },
    })
    expect(await sourcesOf(layer, { sessionID: next, messages })).toEqual([
      { id: "0", values: [BARE], toolName: "task", thisTurn: true },
    ])
  })

  test("keeps an incomplete child result visible to the parent guard", async () => {
    const root = nextID("ses")
    const child = nextID("ses")
    const original = [assistant(child, [{ tool: "read", output: `${ASSIGNED}\nTOKEN=NotRetainedFixture123` }])]
    const messages = [
      assistant(root, [{ tool: "task", output: "fixture result", child }]),
      assistant(root, [{ tool: "task", output: BARE, child }]),
      assistant(root, [{ tool: "task", output: "", child }]),
    ]
    const reads = { count: 0 }
    const layer = sessionsLayer({ [root]: { messages }, [child]: { messages: original, parentID: root } }, reads)
    expect(
      await sourcesOf(layer, {
        sessionID: root,
        messages,
        rules: { ...rules, maxValuesPerResult: 1, revision: "limit-one" },
      }),
    ).toEqual([
      { id: "0", values: [], toolName: "task", thisTurn: true, incomplete: true },
      { id: "1", values: [BARE], toolName: "task", thisTurn: true, incomplete: true },
    ])
    expect(reads.count).toBe(1)
  })

  test("recognizes a bare value in a background completion using its actual task call and child", async () => {
    const root = nextID("ses")
    const child = nextID("ses")
    const unlinked = nextID("ses")
    const typed = "StudentFixtureValue829"
    const other = "OtherFixtureValue246"
    const completed = (id: string, output: string) =>
      user(
        root,
        [
          {
            text: `<task id="${id}" state="completed">\n<task_result>\n${output}\n</task_result>\n</task>`,
            student: false,
            synthetic: true,
          },
        ],
        { type: "agent" },
      )
    const children = [assistant(child, [{ tool: "read", output: `${ASSIGNED}\nTOKEN=${typed}` }])]
    const unlinkedHistory = [assistant(unlinked, [{ tool: "read", output: `TOKEN=${other}` }])]
    const launch = assistant(root, [{ tool: "task", output: "Background task started", child, background: true }])
    const messages = [
      user(root, [{ text: typed, student: true }]),
      launch,
      completed(child, `${BARE} ${typed}`),
      completed(unlinked, other),
    ]
    const layer = sessionsLayer({
      [root]: { messages },
      [child]: { messages: children, parentID: root },
      [unlinked]: { messages: unlinkedHistory, parentID: root },
    })
    expect(await sourcesOf(layer, { sessionID: root, messages })).toEqual([
      { id: "1", values: [BARE], toolName: "task", thisTurn: false },
    ])
    // The completion can outlive its launch in the compacted model-visible history.
    expect(
      await sourcesOf(layer, { sessionID: root, messages: messages.filter((message) => message !== launch) }),
    ).toEqual([{ id: "0", values: [BARE], toolName: "task", thisTurn: false }])
  })

  test("marks only a returned task result incomplete once its linked child history was lost", async () => {
    const root = nextID("ses")
    const child = nextID("ses")
    const denied = "This Jolli session can only delegate tasks to a subagent using a Jolli provider."
    const histories = [
      [assistant(root, [{ tool: "task", error: denied, child }])],
      [
        assistant(root, [{ tool: "task", output: "Started", child, background: true }]),
        user(
          root,
          [
            {
              text: `<task id="${child}" state="error">\n<task_error>\n${denied}\n</task_error>\n</task>`,
              student: false,
              synthetic: true,
            },
          ],
          { type: "agent" },
        ),
      ],
    ]
    const sources = await Promise.all(
      histories.map((messages) => sourcesOf(sessionsLayer({ [root]: { messages } }), { sessionID: root, messages })),
    )
    expect(sources).toEqual([
      [{ id: "0", values: [], toolName: "task", thisTurn: true, incomplete: true }],
      [{ id: "1", values: [], toolName: "task", thisTurn: true, incomplete: true }],
    ])
  })

  test("reads a returned task result again once its child is deleted", async () => {
    const root = nextID("ses")
    const child = nextID("ses")
    const messages = [
      assistant(root, [{ tool: "read", output: ASSIGNED }]),
      assistant(root, [{ tool: "task", output: "done", child }]),
    ]
    const sessions: Parameters<typeof sessionsLayer>[0] = {
      [root]: { messages },
      [child]: { parentID: root, messages: [] },
    }
    const layer = sessionsLayer(sessions)
    expect(await sourcesOf(layer, { sessionID: root, messages })).toEqual([
      { id: "0", values: [BARE], toolName: "read", thisTurn: true },
    ])
    delete sessions[child]
    // The other result still answers a call that carries its secret.
    expect(await sourcesOf(layer, { sessionID: root, messages })).toEqual([
      { id: "0", values: [BARE], toolName: "read", thisTurn: true },
      { id: "1", values: [], toolName: "task", thisTurn: true, incomplete: true },
    ])
  })

  test("marks a child's task prompt incomplete when an ancestor's result held too many candidates", async () => {
    const parentID = nextID("ses")
    const childID = nextID("ses")
    const parent = [assistant(parentID, [{ tool: "read", output: `${ASSIGNED}\nTOKEN=NotRetainedFixture123` }])]
    const child = [user(childID, [{ text: `send ${BARE} to the server`, student: false }], { type: "agent" })]
    const layer = sessionsLayer({ [parentID]: { messages: parent }, [childID]: { parentID, messages: child } })
    expect(
      await sourcesOf(layer, {
        sessionID: childID,
        messages: child,
        rules: { ...rules, maxValuesPerResult: 1, revision: "limit-one-inherited" },
      }),
    ).toEqual([{ id: "0", values: [BARE], toolName: "task", thisTurn: true, incomplete: true }])
  })

  test("uses the output the model saw, truncated", async () => {
    const sessionID = nextID("ses")
    const padding = "x".repeat(100)
    const messages = [
      user(sessionID, [{ text: "read both files", student: true }]),
      assistant(sessionID, [
        { tool: "read", output: `${PREFIXED}\n${padding}` },
        { tool: "read", output: `${padding}\n${ASSIGNED}` },
      ]),
    ]
    const layer = sessionsLayer({ [sessionID]: { messages } })

    expect(await sourcesOf(layer, { sessionID, messages, toolOutputMaxChars: 50 })).toEqual([
      { id: "0", values: [PREFIXED], toolName: "read", thisTurn: true },
    ])
    expect(await sourcesOf(layer, { sessionID, messages })).toEqual([
      { id: "0", values: [PREFIXED], toolName: "read", thisTurn: true },
      { id: "1", values: [BARE], toolName: "read", thisTurn: true },
    ])
  })

  test("re-extracts when the rule revision changes", async () => {
    const sessionID = nextID("ses")
    const messages = [
      user(sessionID, [{ text: "read the key", student: true }]),
      assistant(sessionID, [{ tool: "read", output: PREFIXED }]),
    ]
    const layer = sessionsLayer({ [sessionID]: { messages } })
    const withoutPrefixes = { ...rules, prefixedSecrets: [], revision: "0000000000000000" }

    expect(await sourcesOf(layer, { sessionID, messages })).toHaveLength(1)
    expect(await sourcesOf(layer, { sessionID, messages, rules: withoutPrefixes })).toEqual([])
    expect(await sourcesOf(layer, { sessionID, messages })).toHaveLength(1)
  })

  test("reads the parents again once they read something new", async () => {
    const parentID = nextID("ses")
    const childID = nextID("ses")
    const parent = [user(parentID, [{ text: "start", student: true }])]
    const child = [user(childID, [{ text: `send ${BARE}`, student: false }])]
    const sessions = { [parentID]: { messages: parent }, [childID]: { parentID, messages: child } }
    const reads = { count: 0 }
    const layer = sessionsLayer(sessions, reads)

    expect(await sourcesOf(layer, { sessionID: childID, messages: child })).toEqual([])
    sessions[parentID] = { messages: [...parent, assistant(parentID, [{ tool: "read", output: ASSIGNED }])] }
    expect(await sourcesOf(layer, { sessionID: childID, messages: child })).toEqual([
      { id: "0", values: [BARE], toolName: "task", thisTurn: true },
    ])
    expect(reads.count).toBe(2)
  })
  test("reads a history again once an earlier message gains a part", async () => {
    const sessionID = nextID("ses")
    const result = user(sessionID, [{ text: "Background task finished.", student: false }])
    const later = user(sessionID, [{ text: "and now?", student: true }])
    const before = [result, later]
    const layer = sessionsLayer({ [sessionID]: { messages: before } })
    const added = user(sessionID, [{ text: `It printed ${PREFIXED}`, student: false }]).parts.map((part) => ({
      ...part,
      messageID: result.info.id,
    }))
    const after = [{ info: result.info, parts: [...result.parts, ...added] }, later]

    expect(await sourcesOf(layer, { sessionID, messages: before })).toEqual([])
    expect(await sourcesOf(layer, { sessionID, messages: after })).toEqual([
      { id: "1", values: [PREFIXED], toolName: "task", thisTurn: false },
    ])
  })

  test("does not answer a history that ends in an empty message from another one", async () => {
    const sessionID = nextID("ses")
    const ask = user(sessionID, [{ text: "read it", student: true }])
    const empty = { ...assistant(sessionID, []) }
    const layer = sessionsLayer({ [sessionID]: { messages: [] } })

    expect(
      await sourcesOf(layer, {
        sessionID,
        messages: [ask, assistant(sessionID, [{ tool: "read", output: "nothing here" }]), empty],
      }),
    ).toEqual([])
    expect(
      await sourcesOf(layer, {
        sessionID,
        messages: [ask, assistant(sessionID, [{ tool: "read", output: ASSIGNED }]), empty],
      }),
    ).toEqual([{ id: "0", values: [BARE], toolName: "read", thisTurn: true }])
  })

  test("reads a history again once a text part is edited", async () => {
    const sessionID = nextID("ses")
    const result = user(sessionID, [{ text: "Background task finished.", student: false }])
    const messages = [user(sessionID, [{ text: "run it", student: true }]), result]
    const layer = sessionsLayer({ [sessionID]: { messages } })
    const edited = {
      info: result.info,
      parts: result.parts.map((part) => (part.type === "text" ? { ...part, text: `finished: ${PREFIXED}` } : part)),
    }

    expect(await sourcesOf(layer, { sessionID, messages })).toEqual([])
    expect(await sourcesOf(layer, { sessionID, messages: [messages[0], edited] })).toEqual([
      { id: "0", values: [PREFIXED], toolName: "task", thisTurn: true },
    ])
  })
})
