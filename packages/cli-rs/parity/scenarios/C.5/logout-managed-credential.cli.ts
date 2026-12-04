import { defineCli } from "../../cli/run"
import { integrationRoutes, managedPolicyRoutes, sink } from "./fixture"

// `auth logout` of a host-managed integration with a credential argument: refused before anything is removed,
// instead of ignoring the credential and signing out the whole account.
export default defineCli({
  args: ["auth", "logout", "jolli", "cred_aaaaaaaa0001"],
  env: sink,
  server: { routes: [...integrationRoutes(), ...managedPolicyRoutes] },
})
