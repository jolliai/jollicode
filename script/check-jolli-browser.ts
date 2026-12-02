import { $ } from "bun"
import { dirname, isAbsolute, relative, resolve, sep } from "node:path"
import ts from "typescript"

const sourceFiles = new Bun.Glob("**/*.{ts,mts,cts,tsx,js,jsx,mjs,cjs}")

// Type-only imports can leave no trace in a browser bundle. Check the source paths before building.
export async function checkLocalImports(sourceRoot: string) {
  for (const file of sourceFiles.scanSync({ cwd: sourceRoot, absolute: true })) {
    const text = await Bun.file(file).text()
    for (const entry of ts.preProcessFile(text, true, true).importedFiles) {
      if (!entry.fileName.startsWith("./") && !entry.fileName.startsWith("../")) continue
      const target = relative(sourceRoot, resolve(dirname(file), entry.fileName))
      if (target !== ".." && !target.startsWith(`..${sep}`) && !isAbsolute(target)) continue
      const line = text.slice(0, entry.pos).split("\n").length
      throw new Error(
        `${relative(dirname(sourceRoot), file)}:${line}: import ${entry.fileName} resolves outside packages/jolli/src`,
      )
    }
  }
}

export async function scanBrowserRules(sourceRoot: string) {
  const astGrep = resolve(import.meta.dir, "ast-grep")
  const typescript = await Bun.file(resolve(astGrep, "rules/jolli-browser-boundary.yml")).text()
  // Keep one copy of the matchers while using the correct parser for files that can contain JSX.
  // The explicit scan path scopes both sets of rules to the selected Jolli source directory.
  const rules = Bun.YAML.parse(typescript) as { id: string }[]
  const scanRules = rules
    .flatMap((rule) => [
      { ...rule, files: undefined },
      { ...rule, files: undefined, id: `${rule.id}-jsx`, language: "Tsx" },
    ])
    .map((rule) => JSON.stringify(rule))
    .join("\n---\n")
  const config = resolve(astGrep, "jolli-sgconfig.yml")
  return $`${process.execPath} run ast-grep scan -c ${config} --inline-rules ${scanRules} ${sourceRoot}`
    .cwd(resolve(import.meta.dir, ".."))
    .quiet()
    .nothrow()
}

if (import.meta.main) {
  const directory = resolve(import.meta.dir, "../packages/jolli")
  const sourceRoot = resolve(directory, "src")
  const scan = await scanBrowserRules(sourceRoot)
  await Bun.write(Bun.stdout, scan.stdout)
  await Bun.write(Bun.stderr, scan.stderr)
  if (scan.exitCode !== 0) process.exit(scan.exitCode)

  const manifest: { exports: Record<string, string> } = await Bun.file(resolve(directory, "package.json")).json()
  await checkLocalImports(sourceRoot)
  for (const [specifier, source] of Object.entries(manifest.exports)) {
    if (specifier.includes("*") || source.includes("*") || !source.startsWith("./src/")) {
      throw new Error(`Expected an explicit source entry for @opencode/jolli${specifier.slice(1)}`)
    }
    const build = await Bun.build({
      entrypoints: [resolve(directory, source)],
      target: "browser",
    })
    if (!build.success) throw new AggregateError(build.logs, `Browser build failed for ${specifier}`)
  }
  console.log(`Browser builds passed for ${Object.keys(manifest.exports).length} Jolli exports`)
}
