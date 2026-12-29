use opencode_service::delegate;
use opencode_util::error;

use super::Context;
use crate::args::TrustArgs;

pub fn run(_context: &Context, _args: &TrustArgs) -> error::Result<()> {
    // The TypeScript binary replaces this process, so this process's queued records go first.
    crate::telemetry::flush();
    Err(delegate::forward().into())
}
