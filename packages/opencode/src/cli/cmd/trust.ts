import type { Argv } from "yargs"
import { homedir } from "os"
import { Effect, Option } from "effect"
import { Flag } from "@opencode-ai/core/flag/flag"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { ProjectV2 } from "@opencode-ai/core/project"
import { ProjectTrust } from "@opencode-ai/core/project/trust"
import type { ProjectTrustItems } from "@opencode-ai/core/project/trust-items"
import { ProjectTrustText } from "@opencode-ai/core/project/trust-text"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { effectCmd, fail } from "../effect-cmd"
import * as Prompt from "../effect/prompt"
import { UI } from "../ui"

export const TrustCommand = effectCmd({
  command: "trust [directory]",
  describe: "choose whether a project may run its own code on this computer",
  // Starting an instance loads the project, which is what the user has not agreed to yet.
  instance: false,
  builder: (yargs: Argv) =>
    yargs
      .positional("directory", { type: "string", describe: "project directory, the current one by default" })
      .option("yes", { type: "boolean", describe: "trust the project without asking", default: false })
      .option("revoke", { type: "boolean", describe: "stop trusting the project", default: false }),
  handler: Effect.fn("Cli.trust")(function* (args: { directory?: string; yes: boolean; revoke: boolean }) {
    if (Flag.JOLLICODE_MANAGED_CLI) return yield* fail("jollicode trust is not available in managed mode.")
    if (args.yes && args.revoke) return yield* fail("Use either --yes or --revoke, not both.")

    const fs = yield* FSUtil.Service
    const directory = AbsolutePath.make(yield* fs.resolve(args.directory ?? process.cwd()))
    if (!(yield* fs.isDir(directory))) return yield* fail(`Not a directory: ${ProjectTrustText.printable(directory)}`)
    const target = { directory, worktree: (yield* (yield* ProjectV2.Service).resolve(directory)).directory }
    const trust = yield* ProjectTrust.Service

    if (args.revoke) {
      const removed = yield* trust.revoke(target).pipe(Effect.catch(() => fail("Could not remove the saved decision.")))
      UI.println(
        removed
          ? "Trust removed. This does not undo anything the project has already run."
          : "This project was not trusted.",
      )
      return
    }

    const report = yield* trust.inspect(target)
    if (report.problem) return yield* fail(explain(report.problem))
    if (report.state === "plain") return UI.println("Nothing in this project needs your trust.")
    if (report.state === "trusted") return UI.println("This project is already trusted.")
    if (!report.fingerprint) return yield* fail("This project cannot be trusted.")

    show(directory, report.items)
    if (!args.yes && !(process.stdin.isTTY && process.stdout.isTTY)) {
      return yield* fail("Not trusted. To trust it without a prompt, run: jollicode trust --yes")
    }
    const decision = args.yes
      ? Option.some<ProjectTrust.Decision>("trusted")
      : yield* Prompt.select<ProjectTrust.Decision>({
          message: "Do you trust this project?",
          initialValue: "declined",
          options: [
            { value: "declined", label: "Don't trust" },
            { value: "trusted", label: "Trust this project" },
          ],
        })
    if (Option.isNone(decision)) return
    yield* trust.decide({ ...target, fingerprint: report.fingerprint, decision: decision.value }).pipe(
      Effect.catchTags({
        "ProjectTrust.ChangedError": () => fail("The project changed while you were deciding. Run the command again."),
        "ProjectTrust.StoreError": () => fail("Could not save your decision, so the project is not trusted."),
      }),
    )
    UI.println(decision.value === "trusted" ? "Trusted." : "Not trusted. Jolli Code will not run this project's code.")
  }),
})

function show(directory: string, items: readonly ProjectTrustItems.Item[]) {
  const home = homedir()
  UI.empty()
  UI.println("This project wants to run code on your computer")
  UI.println(
    ProjectTrustText.printable(FSUtil.contains(home, directory) ? `~${directory.slice(home.length)}` : directory),
  )
  UI.empty()
  for (const item of items) {
    const label = item.kind.replaceAll("_", " ").padEnd(13)
    UI.println(`  ${label} ${ProjectTrustText.printable(item.detail ? `${item.detail} (${item.path})` : item.path)}`)
  }
  UI.empty()
  UI.println("Only trust it if you trust its author.")
  UI.println("Later changes to other scripts and packages it uses will not ask again.")
  UI.empty()
}

function explain(problem: ProjectTrust.Problem) {
  const file = ProjectTrustText.printable(problem.path ?? "its files")
  if (problem.reason === "database") return "Could not read your saved decisions, so this project is not trusted."
  if (problem.reason === "unreadable") return `Could not read ${file}, so this project cannot be trusted.`
  return `This project has too much content to check (more than 2,000 files or 20 MB), so it cannot be trusted. Stopped at ${file}.`
}
