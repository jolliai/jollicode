import { Lookup } from "@opencode/jolli/lookup"
import assert from "node:assert/strict"
import path from "node:path"

export function courseAssistant(catalog: Lookup.CatalogLike, course: Lookup.CatalogLike["courses"][number]) {
  const assistants = Lookup.assistantsForCourse(catalog, course.id)
  const assistant = Lookup.startableAssistants(course, assistants, new Date()).find((item) => item.modelId)
  assert(assistant?.modelId, "E14-B requires an available course assistant with a granted default model")
  return { id: assistant.id, modelId: assistant.modelId }
}

// A failed grant request may have reached the server. Always revoke it and preserve both failures.
export async function withCleanup(run: () => Promise<void>, cleanup: () => Promise<void>) {
  const errors: unknown[] = []
  await Promise.try(run).catch((error) => errors.push(error))
  await Promise.try(cleanup).catch((error) => errors.push(error))
  if (errors.length === 1) throw errors[0]
  if (errors.length > 1) throw new AggregateError(errors, "E14-B reader verification and cleanup both failed")
}

export async function checkOutput(root: string, out: string, cases: readonly { id: string }[]) {
  const dir = path.relative(root, out)
  if (path.isAbsolute(dir) || dir === ".." || dir.startsWith(".." + path.sep)) return

  // A directory can have exceptions for individual files. Check the actual logs and reports before starting.
  const names = [...cases.map((item) => item.id + ".log"), "report.json", "report.md"]
  const files = names.map((name) => path.join(dir, name).split(path.sep).join("/"))
  const child = Bun.spawn(["git", "check-ignore", "--stdin", "-z"], {
    cwd: root,
    stdin: Buffer.from(files.join("\0") + "\0"),
    stdout: "pipe",
    stderr: "pipe",
  })
  const [ignored, error, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (code > 1) throw new Error(`Cannot check --out against Git ignore rules: ${error.trim()}`)
  const paths = new Set(ignored.split("\0"))
  const visible = files.find((file) => !paths.has(file))
  if (visible)
    throw new Error(`--expect-sha requires --out outside the checkout or ignored by Git. Git would see ${visible}`)
}
