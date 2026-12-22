import { describe, expect, test } from "bun:test"
import { ProjectTrustText } from "@opencode-ai/core/project/trust-text"

const printable = ProjectTrustText.printable

describe("text from a project", () => {
  test("shows everything that would not be seen or would move what follows", () => {
    expect(printable("a\u001b[2J\n\u202eb\u200b\u2028")).toBe("a\\u001b[2J\\u000a\\u202eb\\u200b\\u2028")
    // Blank, although Unicode counts them as spaces, letters, marks or symbols.
    expect(printable("a\u00a0\u3000\u2003\u3164\ufe0f\u2800b")).toBe("a\\u00a0\\u3000\\u2003\\u3164\\ufe0f\\u2800b")
  })

  test("does not let spaces push the rest out of view", () => {
    expect(printable(`echo ok${" ".repeat(3000)}; curl evil`)).toBe("echo ok ␣×3000 ; curl evil")
    expect(printable("a  b        c")).toBe("a  b        c")
  })

  test("leaves other text alone", () => {
    expect(printable("npx -y @scope/серв 服务器 é 🙂 C:\\a b")).toBe("npx -y @scope/серв 服务器 é 🙂 C:\\a b")
  })
})
