import { Project } from "@/project/project"
import { ProjectV2 } from "@opencode-ai/core/project"
import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiError, HttpApiGroup, OpenApi } from "effect/unstable/httpapi"
import { TrustInfo } from "@/project/trust-info"
import { ForbiddenError, ProjectNotFoundError, ProjectTrustChangedError, UnknownError } from "../errors"
import { Authorization } from "../middleware/authorization"
import { InstanceContextMiddleware } from "../middleware/instance-context"
import { WorkspaceRoutingMiddleware, WorkspaceRoutingQuery } from "../middleware/workspace-routing"
import { described } from "./metadata"
import { Brand } from "@opencode-ai/core/brand"

const root = "/project"
const UpdatePayload = Schema.Struct({
  name: Schema.optional(Schema.String),
  icon: Schema.optional(Project.Info.fields.icon),
  commands: Schema.optional(Project.Info.fields.commands),
})

const TrustDecision = Schema.Struct({
  fingerprint: Schema.String,
  decision: Schema.Literals(["trusted", "declined"]),
})

export const ProjectApi = HttpApi.make("project")
  .add(
    HttpApiGroup.make("project")
      .add(
        HttpApiEndpoint.get("list", root, {
          query: WorkspaceRoutingQuery,
          success: described(Schema.Array(Project.Info), "List of projects"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "project.list",
            summary: "List all projects",
            description: `Get a list of projects that have been opened with ${Brand.name}.`,
          }),
        ),
        HttpApiEndpoint.get("current", `${root}/current`, {
          query: WorkspaceRoutingQuery,
          success: described(Project.Info, "Current project information"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "project.current",
            summary: "Get current project",
            description: `Retrieve the currently active project that ${Brand.name} is working with.`,
          }),
        ),
        HttpApiEndpoint.post("initGit", `${root}/git/init`, {
          query: WorkspaceRoutingQuery,
          success: described(Project.Info, "Project information after git initialization"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "project.initGit",
            summary: "Initialize git repository",
            description: "Create a git repository for the current project and return the refreshed project info.",
          }),
        ),
        HttpApiEndpoint.get("trust", `${root}/trust`, {
          query: WorkspaceRoutingQuery,
          success: described(TrustInfo.Info, "Project trust"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "project.trust.get",
            summary: "Get project trust",
            description: "Get what the current project wants to run on this computer, and whether the user trusts it.",
          }),
        ),
        HttpApiEndpoint.post("decideTrust", `${root}/trust`, {
          query: WorkspaceRoutingQuery,
          payload: TrustDecision,
          success: described(TrustInfo.Info, "Project trust after the decision"),
          error: [ForbiddenError, ProjectTrustChangedError, UnknownError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "project.trust.decide",
            summary: "Decide about project trust",
            description:
              "Save the user's decision about the content with this fingerprint. A project that may run more than before is opened again once no reply is running.",
          }),
        ),
        HttpApiEndpoint.delete("revokeTrust", `${root}/trust`, {
          query: WorkspaceRoutingQuery,
          success: described(TrustInfo.Info, "Project trust after it was removed"),
          error: [ForbiddenError, UnknownError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "project.trust.revoke",
            summary: "Remove project trust",
            description: "Stop trusting the current project. This does not undo anything it has already run.",
          }),
        ),
        HttpApiEndpoint.patch("update", `${root}/:projectID`, {
          params: { projectID: ProjectV2.ID },
          query: WorkspaceRoutingQuery,
          payload: UpdatePayload,
          success: described(Project.Info, "Updated project information"),
          error: [HttpApiError.BadRequest, ProjectNotFoundError],
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "project.update",
            summary: "Update project",
            description: "Update project properties such as name, icon, and commands.",
          }),
        ),
        HttpApiEndpoint.get("directories", `${root}/:projectID/directories`, {
          params: { projectID: ProjectV2.ID },
          query: WorkspaceRoutingQuery,
          success: described(ProjectV2.Directories, "Project directories"),
        }).annotateMerge(
          OpenApi.annotations({
            identifier: "project.directories",
            summary: "List project directories",
            description: "List known local absolute directories for a project.",
          }),
        ),
      )
      .annotateMerge(
        OpenApi.annotations({
          title: "project",
          description: "Experimental HttpApi project routes.",
        }),
      )
      .middleware(InstanceContextMiddleware)
      .middleware(WorkspaceRoutingMiddleware)
      .middleware(Authorization),
  )
  .annotateMerge(
    OpenApi.annotations({
      title: `${Brand.name} experimental HttpApi`,
      version: "0.0.1",
      description: "Experimental HttpApi surface for selected instance routes.",
    }),
  )
