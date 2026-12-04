import { defineCli } from "../../cli/run"
import { integrationRoutes, managedPolicyRoutes, sink } from "./fixture"

// `auth logout` of a host-managed integration named in another case and with a trailing slash: matched by ID before
// the integration registers, then signed out as a whole.
export default defineCli({
  args: ["auth", "logout", "Jolli/"],
  env: sink,
  server: { routes: [...integrationRoutes(), ...managedPolicyRoutes] },
})
