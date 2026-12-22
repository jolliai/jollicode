import { describe, expect, test } from "bun:test"
import { ProjectTrustPrompt } from "@opencode-ai/core/project/trust-prompt"

const restricted = {
  available: true,
  active: "restricted",
  state: "restricted",
  declined: false,
  fingerprint: "one",
} as const

describe("ProjectTrustPrompt", () => {
  test("asks once each time the project is loaded", () => {
    const prompt = ProjectTrustPrompt.create()
    expect(prompt.ask("/a", restricted)).toBe(true)
    expect(prompt.ask("/a", restricted)).toBe(false)
    expect(prompt.ask("/b", restricted)).toBe(true)
    prompt.loaded("/a")
    expect(prompt.ask("/a", restricted)).toBe(true)
  })

  test("asks again after another dialog took its place", () => {
    const prompt = ProjectTrustPrompt.create()
    expect(prompt.ask("/a", restricted)).toBe(true)
    prompt.replaced("/a")
    expect(prompt.ask("/a", restricted)).toBe(true)
  })

  test("leaves content alone that the user closed the question for", () => {
    const prompt = ProjectTrustPrompt.create()
    prompt.ask("/a", restricted)
    prompt.dismissed("/a", "one")
    prompt.loaded("/a")
    expect(prompt.ask("/a", restricted)).toBe(false)
    prompt.loaded("/a")
    expect(prompt.ask("/a", { ...restricted, fingerprint: "two" })).toBe(true)
  })

  test("only lists content that changes while the project is open", () => {
    const prompt = ProjectTrustPrompt.create()
    prompt.ask("/a", restricted)
    prompt.dismissed("/a", "one")
    expect(prompt.ask("/a", { ...restricted, fingerprint: "two" })).toBe(false)
    expect(prompt.ask("/b", { ...restricted, active: "trusted" })).toBe(false)
    expect(prompt.ask("/b", restricted)).toBe(false)
  })

  test("does not ask when there is nothing to decide", () => {
    for (const info of [
      { ...restricted, active: "plain" as const },
      { ...restricted, state: "trusted" as const },
      { ...restricted, state: "plain" as const },
      { ...restricted, declined: true },
      { ...restricted, fingerprint: undefined },
    ])
      expect(ProjectTrustPrompt.create().ask("/a", info)).toBe(false)
  })

  test("asks once saved decisions can be read again, and says until then that they cannot", () => {
    const failed = { ...restricted, problem: { reason: "database" } }
    const prompt = ProjectTrustPrompt.create()
    expect(ProjectTrustPrompt.view(failed)).toBe("problem")
    expect(ProjectTrustPrompt.marked(failed)).toBe(true)
    expect(prompt.ask("/a", failed)).toBe(false)
    expect(prompt.ask("/a", restricted)).toBe(true)
    // It still runs with the trust that it was opened with.
    expect(ProjectTrustPrompt.marked({ ...failed, active: "trusted" })).toBe(false)
  })

  test("shows what the user can do about a project", () => {
    const view = (info: Partial<ProjectTrustPrompt.Info>) => ProjectTrustPrompt.view({ ...restricted, ...info })
    expect(view({ available: false })).toBe("unavailable")
    expect(view({})).toBe("question")
    expect(view({ active: "plain" })).toBe("question")
    expect(view({ active: "trusted" })).toBe("question")
    expect(view({ fingerprint: undefined })).toBe("problem")
    expect(view({ state: "trusted" })).toBe("pending")
    expect(view({ state: "trusted", active: "trusted" })).toBe("trusted")
    expect(view({ state: "plain" })).toBe("reopen")
    expect(view({ state: "plain", active: "plain" })).toBe("plain")
  })

  test("marks a project that is held back or has new content", () => {
    const marked = (info: Partial<ProjectTrustPrompt.Info>) => ProjectTrustPrompt.marked({ ...restricted, ...info })
    expect(marked({})).toBe(true)
    expect(marked({ active: "plain" })).toBe(true)
    expect(marked({ state: "trusted" })).toBe(true)
    expect(marked({ state: "plain", active: "plain" })).toBe(false)
    expect(marked({ state: "trusted", active: "trusted" })).toBe(false)
    expect(marked({ available: false })).toBe(false)
  })
})
