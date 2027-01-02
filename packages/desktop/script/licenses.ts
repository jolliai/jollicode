import { Brand } from "@opencode/util/brand"
import { $ } from "bun"
import path from "node:path"
import { Licenses } from "../../script/src/licenses"

const output = "out/licenses"

for (const name of ["LICENSE", "NOTICE"]) await Bun.write(path.join(output, name), Bun.file(`../../${name}`))

const modules = await Promise.all(["out/main", "out/preload", "out/renderer"].map(Licenses.recordedModules))

const packages = await Licenses.manifest(
  [...Licenses.packageRoots(modules.flat()), ...(await Licenses.dependencyRoots("."))],
  process.env.JOLLI_PUBLISH === "true" ? "release" : "preview",
)

await Bun.write(
  path.join(output, "THIRD-PARTY-LICENSES.txt"),
  [
    await Bun.file(Licenses.NOTICE_PATH).text(),
    Licenses.render(packages, {
      product: `${Brand.name} Desktop`,
      preamble: [
        "Electron and Chromium notices are in LICENSE.electron.txt and LICENSES.chromium.html.",
        "The bundled CLI and Bun notices are in ../jollicode-cli-THIRD-PARTY-LICENSES.txt.",
      ],
    }),
  ].join("\n"),
)

// A fresh Electron installation may have deferred the runtime download until first use.
const electron = path.dirname(Bun.resolveSync("electron/package.json", import.meta.dir))

if (!(await Bun.file(path.join(electron, "dist", "LICENSE")).exists()))
  await $`node ${path.join(electron, "install.js")}`

await Bun.write(path.join(output, "LICENSE.electron.txt"), Bun.file(path.join(electron, "dist", "LICENSE")))

await Bun.write(
  path.join(output, "LICENSES.chromium.html"),
  Bun.file(path.join(electron, "dist", "LICENSES.chromium.html")),
)
