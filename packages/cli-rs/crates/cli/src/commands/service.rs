//! Service commands operate on the registration for the selected channel.

use std::path::PathBuf;
use std::sync::Arc;

use opencode_api::transport::{Reqwest, Transport};
use opencode_local::channel::Channels;
use opencode_local::paths::Paths;
use opencode_local::registration;
use opencode_local::service_config::{Edit, ServiceConfig};
use opencode_service::connect::{self, Env};
use opencode_service::delegate;
use opencode_service::discover::{self, Found};
use opencode_service::probe;
use opencode_service::stop::{self, Poll, Pty};
use opencode_service::ts_command::TsCommand;
use opencode_util::error;

use super::Context;
use super::client::block_on;
use crate::args::{ServiceArgs, ServiceCommand};
use crate::output::{Exit, print};

pub fn run(_context: &Context, args: &ServiceArgs) -> error::Result<()> {
    let Some(command) = &args.command else { return crate::help::print(&["service"]) };
    let local = Local::from_env()?;
    match command {
        ServiceCommand::Start => {
            local.config().read()?;
            print(&(block_on(local.ensure())??.service.endpoint.url + "\n"))
        }
        ServiceCommand::Restart => {
            local.config().read()?;
            print(&(block_on(local.restart())?? + "\n"))
        }
        ServiceCommand::Status => {
            let found = block_on(local.discover())?;
            print(&(found.map_or("stopped".into(), |found| found.service.endpoint.url) + "\n"))
        }
        ServiceCommand::Stop => block_on(local.stop())?,
        ServiceCommand::Get(get) => print(&(local.config().get(get.key.as_deref(), get.name.as_deref())? + "\n")),
        ServiceCommand::Set(set) => {
            let edit = Edit::set(&set.key, &set.value, set.env_value.as_deref())?;
            if edit.needs_tunnel() {
                local.config().read()?;
                // The TS command creates the tunnel in the foreground, then stops the service and writes
                // the route; a tunnel that cannot be created leaves remote access off.
                let child = delegate::enable_remote(&TsCommand::from_env())?;
                let status = crate::signals::wait_child("enable remote access", child, false)?;
                return match delegate::exit_code(status) {
                    0 => Ok(()),
                    code => Err(Exit(u8::try_from(code).unwrap_or(1)).into()),
                };
            }
            local.edit(&edit)
        }
        ServiceCommand::Unset(unset) => local.edit(&Edit::unset(&unset.key, unset.name.as_deref())?),
    }
}

/// The paths, environment, and channel the service commands work in.
pub struct Local {
    pub paths: Paths,
    pub env: Env,
    pub channel: String,
    transport: Arc<dyn Transport>,
}

impl Local {
    pub fn from_env() -> error::Result<Self> {
        Ok(Self::new(Paths::from_env()?, Env::from_env()))
    }

    pub fn new(paths: Paths, env: Env) -> Self {
        let channel = Channels::from_vars(|name| match name {
            "OPENCODE_CHANNEL" => env.channel.clone().map(Into::into),
            _ => None,
        })
        .channel;
        Self { paths, env, channel, transport: Arc::new(Reqwest::default()) }
    }

    pub fn config(&self) -> ServiceConfig {
        ServiceConfig::new(&self.paths, &self.channel)
    }

    pub fn transport(&self) -> Arc<dyn Transport> {
        self.transport.clone()
    }

    /// The ready service this client would use (`Service.discover` without a version).
    pub async fn discover(&self) -> Option<Found> {
        discover::discover(self.transport.as_ref(), &self.paths, self.env.channel.as_deref()).await.ok()
    }

    /// A ready service, started quietly when none runs (`Service.ensure`).
    pub async fn ensure(&self) -> error::Result<Found> {
        Ok(connect::reconnect(self.transport.clone(), &self.paths, &self.env).await?)
    }

    /// `Service.stop`. The registration stopped is the discovered service's, else one that is still starting,
    /// else the client channel's. No explicit daemon shutdown: stopping without a handoff drops the daemon's
    /// owner, which stops it with its processes.
    pub async fn stop(&self) -> error::Result<()> {
        stop::stop(self.transport.clone(), &self.stopped().await, Pty::Clear, Poll::default()).await?;
        Ok(())
    }

    // The registration `stop` stops.
    async fn stopped(&self) -> PathBuf {
        match discover::discover(self.transport.as_ref(), &self.paths, self.env.channel.as_deref()).await {
            Ok(found) => found.file,
            Err(missing) => missing.pending.unwrap_or_else(|| self.file()),
        }
    }

    async fn restart(&self) -> error::Result<String> {
        self.stop_for_replacement().await?;
        Ok(self.ensure().await?.service.endpoint.url)
    }

    /// `Service.stopForReplacement`: stops the owner a restart or configuration change replaces. It never crosses
    /// the managed-launcher boundary to a live owner, discards a pinned owner only once it has exited, and lets a
    /// managed launcher stop a live owner only after its policy checks out, since the registration's marks can
    /// disagree with it.
    async fn stop_for_replacement(&self) -> error::Result<()> {
        let found = discover::discover(self.transport.as_ref(), &self.paths, self.env.channel.as_deref()).await;
        let file = match found {
            Ok(found) => found.file,
            Err(missing) => missing.pending.unwrap_or_else(|| self.file()),
        };
        let registered = registration::read(&file);
        if let Some(owner) = &registered {
            self.refuse_across_boundary(owner).await?;
            if owner.gateway_pinned {
                // The boundary is settled above, so an owner across it that has exited is discarded like any other.
                stop::discard_exited(&file, owner, owner.managed).await?;
                return Ok(());
            }
            if self.env.managed && owner.managed {
                self.verify_replacement(owner).await?;
            }
        }
        stop::stop_registered(self.transport.clone(), &file, registered.as_ref(), Pty::Clear, Poll::default()).await?;
        Ok(())
    }

    /// TS `verifyReplacement`: a ready owner's policy is checked; a positive starting or failed answer permits
    /// replacing it by its registration's mark; an owner that does not answer but still runs is kept.
    async fn verify_replacement(&self, owner: &registration::Registration) -> error::Result<()> {
        match probe::probe(self.transport.as_ref(), owner, probe::REQUEST_TIMEOUT).await.service {
            Some(service) if service.state == probe::State::Ready => {
                connect::check_managed(self.transport.clone(), &service.endpoint).await?;
            }
            Some(_) => {}
            None if !stop::owner_exited(owner).await => {
                return Err(error::Error::msg(connect::managed_guidance(
                    "Could not verify the managed service before replacement.",
                )));
            }
            None => {}
        }
        Ok(())
    }

    /// `Service.stopOwn`: disabling the service is a deliberate stop, but not across the managed-launcher boundary.
    async fn stop_own(&self) -> error::Result<()> {
        // One read for the check and the stop: an owner registered after the check is not stopped (TS passes the same
        // `info` to `stopRegistered`).
        let file = self.stopped().await;
        let registered = registration::read(&file);
        if let Some(owner) = &registered {
            self.refuse_across_boundary(owner).await?;
        }
        stop::stop_registered(self.transport.clone(), &file, registered.as_ref(), Pty::Clear, Poll::default()).await?;
        Ok(())
    }

    /// The managed-launcher boundary protects a live owner; one whose process has exited is no one's to protect.
    async fn refuse_across_boundary(&self, owner: &registration::Registration) -> error::Result<()> {
        match probe::managed_refusal(owner.managed, self.env.managed) {
            Some(refusal) if !stop::owner_exited(owner).await => Err(error::Error::msg(refusal)),
            _ => Ok(()),
        }
    }

    /// `ServiceConfig.set` or `unset` for every key but `remote true`: validates the existing config first,
    /// stops the service as TS does (only an owner this client may replace), then writes the file.
    pub fn edit(&self, edit: &Edit) -> error::Result<()> {
        self.config().read()?;
        if matches!(edit, Edit::Disabled(true)) {
            block_on(self.stop_own())??;
        } else if edit.stops_service() {
            block_on(self.stop_for_replacement())??;
        }
        self.config().apply(edit)?;
        Ok(())
    }

    fn file(&self) -> PathBuf {
        registration::Files::new(&self.paths, &self.channel).file
    }
}
