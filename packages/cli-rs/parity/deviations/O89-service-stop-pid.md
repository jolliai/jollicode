# O89: `service stop` checks the registered process before signalling it

**TypeScript.** The standalone client checks the registration again before an explicit stop. The CLI also
supplies an OS process identity check. During timeout recovery and restart of a gateway-pinned service, both
clients require a matching start identity before signalling a live process. A missing PID or a different start
identity permits stale registration cleanup without a signal, subject to the managed and version checks.
If the identity cannot be confirmed, recovery refuses to stop the process. If another service has taken
over, the client checks the new registration before reporting an error about the old owner. When the old
owner has exited, cleanup must remove its ticket before deleting the registration. A directory at the
ticket path cannot provide a ticket and is left untouched. Both clients check for a successor after the
last identity lookup before SIGTERM, including when that lookup fails. After SIGTERM, escalation follows
the original process even if it has unregistered.

**Rust.** When a live process has a recorded `processIdentity`, `stop::stop` requires the OS start identity to
match. A registration can be copied during migration, so its modification time alone cannot override a mismatch.
For legacy registrations without that field, Linux checks that the process started no later than the file was
written, allowing one second for clock granularity. When this check is unavailable, Rust falls back to the
service probe. The legacy fallback accepts a matching service, an incompatible HTTP 404 response or a probe
timeout. A failed ownership check leaves the process, registration and terminal ticket intact. Automatic
recovery of a gateway-pinned service requires confirmation that the original process is gone. As in TypeScript,
a changed registration triggers rediscovery and a ticket removal error preserves the old registration.
Both implementations report failure to remove the pinned registration unless it is already gone.
If the process exits during a failed identity lookup, Rust can refuse recovery until the next attempt.
TypeScript checks the PID again after the failed lookup.

**Reason.** Defects the TS client shares are fixed in Rust and recorded as deviations.

## Registration changes during restart or replacement

**TypeScript.** An explicit restart uses the same registration for the lifecycle checks and the stop.
The CLI checks the selected ready service's policy during automatic replacement from a managed launcher, and the
stop path rechecks the selected registration before preparing handoff. Starting or failed services are checked
using their managed registration. Timeout recovery rechecks the registration before clearing the terminal
ticket and resumes discovery if it observes a successor. A deliberate channel stop records its intent even
if the selected process exits.

**Rust.** An explicit restart uses the same registration for the managed-state check and the stop. Automatic
replacement passes the selected registration to the stop and, for a managed launcher, checks a ready service's
policy. A starting or failed service is checked using its managed registration.
Rust checks that the registration still matches before starting PTY handoff, before the fallback shutdown, before
writing or clearing the handoff record, and before signaling the process.

**Reason.** A successor can register while an earlier request is in flight and reuse the same address and password.
Each check skips its operation if it observes that the selected registration is no longer current.
