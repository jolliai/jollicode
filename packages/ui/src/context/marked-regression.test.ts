import { expect, test } from "bun:test"
import { Marked } from "marked"
import { createUntrustedMarkdown } from "./marked-base"

test("preserves code spans adjacent to tildes", async () => {
  const marked = new Marked()

  expect(await marked.parse("~`0.1576` to measurement-window-only `0.00092`")).toBe(
    "<p>~<code>0.1576</code> to measurement-window-only <code>0.00092</code></p>\n",
  )
  expect(await marked.parse("`before`~`after`")).toBe("<p><code>before</code>~<code>after</code></p>\n")
  expect(await marked.parse("~~`deleted code`~~")).toBe("<p><del><code>deleted code</code></del></p>\n")
})

test("untrusted Markdown keeps unsafe markup inert and requires review for external links", () => {
  const parse = createUntrustedMarkdown()

  const html = parse(
    [
      "**Report**",
      '<b class="inline">raw HTML</b>',
      "![Diagram](https://example.com/image.png)",
      "[Source](https://example.com/read?q=one&sort=two)",
      "[Local file](file:///tmp/reference.txt)",
      "<script>example()</script>",
      "```html\n<script>example()</script>\n```",
    ].join("\n\n"),
  )

  expect(html).toContain("<strong>Report</strong>")
  expect(html).toContain("&lt;b class=&quot;inline&quot;&gt;raw HTML&lt;/b&gt;")
  expect(html).toContain("Diagram")
  expect(html).not.toContain("<img")
  expect(html).not.toContain("file:///")
  expect(html).toContain('data-external-link="https://example.com/read?q=one&amp;sort=two"')
  expect(html).toContain('<pre><code class="language-html">&lt;script&gt;example()&lt;/script&gt;')
  expect(html).not.toContain("<script>")
})
