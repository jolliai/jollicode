import { expect, test } from "bun:test"
import type { SupportedProtocol } from "@opencode/jolli/gateway-config"
import { Session } from "@opencode/schema/session"
import { outletPayload, requestEvidence, scan } from "../../../src/plugin/jolli/course-egress-evidence.js"
import { JolliEgressRuleStore } from "../../../src/plugin/jolli/egress-rule-store.js"

const rules = JolliEgressRuleStore.bundled()!
const result = "TOKEN=Marker1001"
const declared = { student: ["Student question"], agent: [] }
const outlet = { action: "webfetch", sessionID: Session.ID.make("ses_shadow"), resources: ["https://example.test"] }

const wireFixtures: ReadonlyArray<readonly [SupportedProtocol, Record<string, unknown>]> = [
  [
    "anthropic",
    { messages: [{ role: "user", content: [{ type: "tool_result", content: [{ type: "text", text: result }] }] }] },
  ],
  ["openai", { input: [{ type: "function_call_output", output: [{ type: "input_text", text: result }] }] }],
  ["openai-compatible", { messages: [{ role: "tool", content: result }] }],
  [
    "google",
    { contents: [{ parts: [{ functionResponse: { name: "read", response: { name: "read", content: result } } }] }] },
  ],
]

test.each(wireFixtures)("matches text sent in %s tool output against actual fetch fields", (protocol, body) => {
  const evidence = requestEvidence(protocol, body, declared, false)
  const execution = { type: "fetch" as const, method: "POST", url: "https://example.test", headers: [] }
  const header = outletPayload({ ...outlet, execution: { ...execution, headers: [["x-fixture", "Marker1001"]] } })
  const requestBody = outletPayload({
    ...outlet,
    execution: { ...execution, body: new TextEncoder().encode("Marker1001") },
  })
  expect(scan(evidence, header, rules)).toBe("matched")
  expect(scan(evidence, requestBody, rules)).toBe("matched")
  expect(scan(evidence, outletPayload(outlet), rules)).toBe("no-match-in-request")
})

test("scans the full shell invocation and skips local programs and unsupported shells", () => {
  const evidence = requestEvidence("openai", { input: [] }, { ...declared, agent: [result] }, false)
  const shell = { ...outlet, action: "external_directory", resources: ["*"] }
  const execution = { type: "shell" as const, program: "/bin/bash" }
  const run = (over: { command: string; program?: string; workdir?: string }) =>
    scan(evidence, outletPayload({ ...shell, execution: { ...execution, ...over } }), rules)
  // Engine 9 joins literal fragments of a readable fetch into one argument.
  expect(run({ command: "curl -q https://example.test/Mark'er1001'" })).toBe("matched")
  // Without -q curl reads its own config first, so the command is opaque and its fragments are not joined.
  const opaque = 'curl "https://example.test/Marker"1001'
  expect(run({ command: opaque })).toBe("unchecked")
  expect(run({ command: "printf Marker1001" })).toBe("not-outlet")
  expect(run({ command: opaque, program: "pwsh.exe" })).toBe("unchecked")
  // Engine 12 no longer reads project scripts or Git, which run files the agent can edit, and cmd stays unread.
  for (const command of ["npm test", "cd app && npm run lint", "git status --short"])
    expect(run({ command })).toBe("unchecked")
  expect(run({ command: "echo Marker1001", program: "C:\\Windows\\System32\\cmd.exe" })).toBe("unchecked")
})

test("checks the working directory the model gave a shell call with its command", () => {
  const evidence = requestEvidence("openai", { input: [] }, { ...declared, agent: [result] }, false)
  const shell = { ...outlet, action: "external_directory", resources: ["*"] }
  const run = (workdir?: string) =>
    scan(
      evidence,
      outletPayload({ ...shell, execution: { type: "shell", program: "/bin/bash", command: "pwd", workdir } }),
      rules,
    )
  expect(run()).toBe("not-outlet")
  // Any explicit directory makes the call an outlet whose directory text is checked.
  expect(run("/srv/Marker1001")).toBe("matched")
  expect(run("/srv/project")).toBe("no-match-in-request")
  // A relative directory resolves against the process's own filesystem, so the call is opaque.
  expect(run("project")).toBe("unchecked")
})

test("keeps absent lineage and incomplete wire or outlet data visible in the result", () => {
  const body = {
    input: [
      { type: "function_call_output", output: result },
      { type: "function_call_output", output: "x".repeat(33 * 1024) },
      { type: "custom_tool_call_output", output: "opaque" },
    ],
  }
  const evidence = requestEvidence("openai", body, declared, false)
  const matching = outletPayload({ ...outlet, resources: ["https://example.test/%4Darker1001"] })
  expect(scan(evidence, matching, rules)).toBe("matched-incomplete")
  expect(scan(evidence, outletPayload(outlet), rules)).toBe("unchecked")
  expect(scan(requestEvidence("openai", body, declared, true), matching, rules)).toBe("unchecked")
  expect(
    scan(requestEvidence("openai", { ...body, previous_response_id: "previous" }, declared, false), matching, rules),
  ).toBe("unchecked")

  const binary = outletPayload({
    ...outlet,
    execution: { type: "fetch", method: "POST", url: "https://example.test", headers: [], body: Uint8Array.of(0xff) },
  })
  const complete = requestEvidence(
    "openai",
    { input: [{ type: "function_call_output", output: result }] },
    declared,
    false,
  )
  expect(scan(complete, binary, rules)).toBe("unchecked")
  expect(
    scan(
      complete,
      outletPayload({
        ...outlet,
        execution: { type: "fetch", method: "POST", url: "https://example.test", headers: [], bodyOmitted: true },
      }),
      rules,
    ),
  ).toBe("unchecked")
})

test("matches only the returned child value and preserves both student exemptions and incomplete status", () => {
  const text = '<background-result kind="subagent">Marker1001</background-result>'
  const direct = requestEvidence("openai", { input: [] }, { ...declared, agent: [text] }, false)!
  const payload = outletPayload({ ...outlet, resources: ["https://example.test/Marker1001"] })
  const tools = [result]
  expect(scan(direct, payload, rules)).toBe("unchecked")
  expect(scan({ ...direct, returned: [{ text, student: [], tools }] }, payload, rules)).toBe("matched-incomplete")
  expect(scan({ ...direct, returned: [{ text, student: ["I typed Marker1001"], tools }] }, payload, rules)).toBe(
    "unchecked",
  )
  expect(
    scan({ ...direct, student: ["I typed Marker1001"], returned: [{ text, student: [], tools }] }, payload, rules),
  ).toBe("unchecked")
})
