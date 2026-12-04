//! One-shot model directory readiness, matching the TypeScript run preparation.

use std::time::Duration;

use opencode_api::client::Client;
use opencode_api::error::Error;
use opencode_api::generated::{
    AgentListInput, ConfigEntry, ConfigEntryDocumentInfoModel, ConfigGetInput, ExperimentalFlagGetInput,
    IntegrationGetInput, IntegrationID, IntegrationInfo, IntegrationListInput, IntegrationModelCatalogStatus,
    LocationPublicInfo, LocationQueryInput, ModelDefaultInput, PluginListInput, ProviderGetInput, ProviderID,
};
use tokio::time::{Instant, sleep, timeout, timeout_at};

use crate::target::{Preparation, Prepared, TargetError};

/// Optional catalog waits share one budget per command and bound themselves, so one expires without failing it.
const BUDGET: Duration = Duration::from_secs(20);
/// A required directory waits for the server's own verdict. The server fails a refresh after 45 seconds, so this bound
/// only covers a server that stops answering. Same value as the TypeScript CLI.
const REQUIRED_WAIT: Duration = Duration::from_secs(60);
const PRODUCT_PROVIDERS: &[&str] = &["jolli-openai-compatible", "jolli-openai", "jolli-anthropic", "jolli-google"];

/// Authentication only needs the integration to register, not its model directory to finish. `ready` also
/// waits for what other plugins may still add to an integration that is already listed, such as a login method.
pub async fn integration(
    client: &Client,
    location: Option<LocationQueryInput>,
    target: &str,
    ready: impl Fn(&IntegrationInfo) -> bool,
) -> Result<IntegrationInfo, TargetError> {
    let target = target.trim_end_matches('/');
    timeout(Duration::from_secs(5), async {
        loop {
            let found = match client
                .integration_get(&IntegrationGetInput {
                    integration_id: IntegrationID(target.into()),
                    location: location.clone(),
                })
                .await
            {
                Ok(response) => Some(response.data),
                Err(error) if not_found(&error) => client
                    .integration_list(&IntegrationListInput { location: location.clone() })
                    .await
                    .map_err(TargetError::Request)?
                    .data
                    .into_iter()
                    .find(|entry| entry.id.0 == target || entry.name.to_lowercase() == target.to_lowercase()),
                Err(error) => return Err(TargetError::Request(error)),
            };
            if let Some(integration) = found.filter(|integration| ready(integration)) {
                return Ok(integration);
            }
            sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .map_err(|_| TargetError::Prepare(format!("Integration not found: {target}")))?
}

pub async fn list_ready(client: &Client, input: &LocationPublicInfo) -> Result<(), TargetError> {
    let deadline = Instant::now() + BUDGET;
    wait_plugins(client, input).await;
    let location = Some(LocationQueryInput { directory: Some(input.directory.0.clone()) });
    client.config_get(&ConfigGetInput { location: location.clone() }).await.map_err(TargetError::Request)?;
    let flags = match client.experimental_flag_get(&ExperimentalFlagGetInput { location: location.clone() }).await {
        Ok(response) => response.data,
        Err(error) if not_found(&error) => Default::default(),
        Err(error) => return Err(TargetError::Request(error)),
    };
    let integrations =
        client.integration_list(&IntegrationListInput { location }).await.map_err(TargetError::Request)?.data;
    if flags.get("jolli_login") == Some(&true) {
        wait(client, input, Some("jolli"), None, Some(true), false, deadline).await?;
    }
    for integration in integrations.iter().filter(|entry| {
        entry.experimental.as_ref().and_then(|experimental| experimental.model_catalog.as_ref()).is_some()
    }) {
        if integration.id.0 != "jolli" || flags.get("jolli_login") != Some(&true) {
            wait(client, input, Some(&integration.id.0), None, None, false, deadline).await?;
        }
    }
    Ok(())
}

pub async fn prepare(client: &Client, input: Preparation) -> Result<Prepared, TargetError> {
    let deadline = Instant::now() + BUDGET;
    wait_plugins(client, &input.location).await;
    let location = Some(LocationQueryInput { directory: Some(input.location.directory.0.clone()) });
    let flags = match client.experimental_flag_get(&ExperimentalFlagGetInput { location: location.clone() }).await {
        Ok(response) => response.data,
        Err(error) if not_found(&error) => Default::default(),
        Err(error) => return Err(TargetError::Request(error)),
    };
    if let Some(model) = &input.model {
        wait(
            client,
            &input.location,
            None,
            Some(&model.provider_id.0),
            flags.get("jolli_login").copied(),
            true,
            deadline,
        )
        .await?;
        return Ok(Prepared { model: input.model, agent: input.agent });
    }
    let config =
        client.config_get(&ConfigGetInput { location: location.clone() }).await.map_err(TargetError::Request)?;
    let documents: Vec<_> = config
        .iter()
        .filter_map(|entry| match entry {
            ConfigEntry::Document(document) => Some(&document.info),
            _ => None,
        })
        .collect();
    let agents =
        client.agent_list(&AgentListInput { location: location.clone() }).await.map_err(TargetError::Request)?;
    let agent = input
        .agent
        .as_deref()
        .or_else(|| documents.iter().rev().find_map(|document| document.default_agent.as_deref()))
        .unwrap_or("build");
    let configured = documents
        .iter()
        .rev()
        .find_map(|document| document.agents.as_ref()?.get(agent)?.model.as_ref())
        .or_else(|| documents.iter().rev().find_map(|document| document.model.as_ref()));
    let provider = agents
        .data
        .iter()
        .find(|entry| entry.id.0 == agent)
        .and_then(|entry| entry.model.as_ref())
        .map(|model| model.provider_id.0.clone())
        .or_else(|| {
            configured.and_then(|model| match model {
                ConfigEntryDocumentInfoModel::String(model) => {
                    model.split_once('/').map(|(provider, _)| provider.to_owned())
                }
                ConfigEntryDocumentInfoModel::Object(model) => Some(model.provider_id.clone()),
                _ => None,
            })
        });
    if let Some(provider) = provider {
        wait(client, &input.location, None, Some(&provider), flags.get("jolli_login").copied(), true, deadline).await?;
    } else {
        if flags.get("jolli_login") == Some(&true) {
            wait(client, &input.location, Some("jolli"), None, Some(true), false, deadline).await?;
        }
        let mut seen = std::collections::HashSet::new();
        for provider in
            documents.iter().filter_map(|document| document.providers.as_ref()).flat_map(|providers| providers.keys())
        {
            if seen.insert(provider) {
                wait(client, &input.location, None, Some(provider), flags.get("jolli_login").copied(), false, deadline)
                    .await?;
            }
        }
    }
    client.model_default(&ModelDefaultInput { location }).await.map_err(TargetError::Request)?;
    Ok(Prepared { model: input.model, agent: input.agent })
}

async fn wait_plugins(client: &Client, location: &LocationPublicInfo) {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let response = client
            .plugin_list(&PluginListInput {
                location: Some(LocationQueryInput { directory: Some(location.directory.0.clone()) }),
            })
            .await;
        match response {
            Ok(response) if response.data.is_empty() && Instant::now() < deadline => {
                sleep(Duration::from_millis(25)).await
            }
            _ => return,
        }
    }
}

/// Wait only for a declared directory lifecycle or a product integration expected to register.
pub async fn wait(
    client: &Client,
    location: &LocationPublicInfo,
    integration: Option<&str>,
    provider: Option<&str>,
    enabled: Option<bool>,
    required: bool,
    deadline: Instant,
) -> Result<(), TargetError> {
    let deadline = if required { Instant::now() + REQUIRED_WAIT } else { deadline };
    let location = Some(LocationQueryInput { directory: Some(location.directory.0.clone()) });
    let waiting = async move {
        loop {
            let integrations = match integration {
                Some(id) => match client
                    .integration_get(&IntegrationGetInput {
                        integration_id: IntegrationID(id.into()),
                        location: location.clone(),
                    })
                    .await
                {
                    Ok(response) => vec![response.data],
                    Err(error) if not_found(&error) => Vec::new(),
                    Err(error) => return Err(TargetError::Request(error)),
                },
                None => {
                    client
                        .integration_list(&IntegrationListInput { location: location.clone() })
                        .await
                        .map_err(TargetError::Request)?
                        .data
                }
            };
            let matching: Vec<_> = integrations
                .iter()
                .filter(|entry| {
                    integration.is_some()
                        || entry
                            .experimental
                            .as_ref()
                            .and_then(|experimental| experimental.model_catalog.as_ref())
                            .is_some_and(|catalog| {
                                provider.is_none_or(|provider| catalog.provider_i_ds.iter().any(|id| id == provider))
                            })
                })
                .collect();
            if let Some(failed) = matching.iter().find(|entry| {
                required
                    && entry
                        .experimental
                        .as_ref()
                        .and_then(|experimental| experimental.model_catalog.as_ref())
                        .is_some_and(|catalog| catalog.status == IntegrationModelCatalogStatus::Failed)
            }) {
                let message = failed
                    .experimental
                    .as_ref()
                    .and_then(|experimental| experimental.model_catalog.as_ref())
                    .and_then(|catalog| catalog.error.as_ref())
                    .map_or("unavailable", |error| error.message.as_str());
                return Err(TargetError::Prepare(format!("Model catalog for {} failed: {message}", failed.id.0)));
            }
            if !matching.is_empty()
                && matching.iter().all(|entry| {
                    entry.experimental.as_ref().and_then(|experimental| experimental.model_catalog.as_ref()).is_none_or(
                        |catalog| {
                            matches!(
                                catalog.status,
                                IntegrationModelCatalogStatus::Ready | IntegrationModelCatalogStatus::Empty
                            ) || (!required && catalog.status == IntegrationModelCatalogStatus::Failed)
                        },
                    )
                })
            {
                return Ok(());
            }
            if matching.is_empty()
                && let Some(provider) = provider
            {
                match client
                    .provider_get(&ProviderGetInput {
                        provider_id: ProviderID(provider.into()),
                        location: location.clone(),
                    })
                    .await
                {
                    Ok(response) => {
                        let owner = integrations.iter().find(|entry| {
                            entry.id.0 == response.data.integration_id.as_ref().map_or(provider, |id| id.0.as_str())
                        });
                        if owner.is_some_and(|owner| {
                            owner
                                .experimental
                                .as_ref()
                                .and_then(|experimental| experimental.model_catalog.as_ref())
                                .is_none()
                        }) || owner.is_none() && response.data.integration_id.is_none()
                        {
                            return Ok(());
                        }
                    }
                    Err(error) if not_found(&error) => {
                        if !PRODUCT_PROVIDERS.contains(&provider) || enabled == Some(false) {
                            return Ok(());
                        }
                    }
                    Err(error) => return Err(TargetError::Request(error)),
                }
            }
            sleep(Duration::from_millis(25)).await;
        }
    };
    // An optional directory only improves the default; when it never settles the command goes on without it.
    timeout_at(deadline, waiting).await.unwrap_or_else(|_| {
        if !required {
            return Ok(());
        }
        // Same text as the TypeScript CLI, which names the directory it waited for.
        let target = integration.or(provider).map(|id| format!(" for {id}")).unwrap_or_default();
        Err(TargetError::Prepare(format!("Timed out waiting for model catalog{target}")))
    })
}

fn not_found(error: &Error) -> bool {
    matches!(error, Error::UnexpectedStatus { status: 404 } | Error::Status { status: 404, .. })
        || error.declared().is_some_and(|error| error.status == 404)
}
