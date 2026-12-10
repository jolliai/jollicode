//! Only clients connected to a local server upload their terminal environment for shells and tools.

use indexmap::IndexMap;
use opencode_api::client::Client;
use opencode_api::generated::{SessionEnvironmentInput, SessionID};

/// Mirrors `BrandEnv.childEnv`, as checked against the TypeScript oracle below.
const PRIVATE: [&str; 13] = [
    "JOLLICODE_EDITOR_AUTH_TOKEN",
    "JOLLICODE_PASSWORD",
    "JOLLICODE_SERVER_PASSWORD",
    "JOLLICODE_AUTH_CONTENT",
    "JOLLICODE_CONFIG_CONTENT",
    "JOLLICODE_CLI_CONFIG_CONTENT",
    "JOLLICODE_JOLLI_TOKEN",
    "OPENCODE_PASSWORD",
    "OPENCODE_SERVER_PASSWORD",
    "OPENCODE_AUTH_CONTENT",
    "OPENCODE_CONFIG_CONTENT",
    "OPENCODE_CLI_CONFIG_CONTENT",
    "OPENCODE_JOLLI_TOKEN",
];

/// `Env.session()`: the process environment without private settings. Variables whose
/// name or value is not UTF-8 are skipped, as Node's `process.env` cannot hold them either.
pub fn session_environment() -> IndexMap<String, String> {
    filter(std::env::vars_os().filter_map(|(name, value)| Some((name.into_string().ok()?, value.into_string().ok()?))))
}

/// The privacy filter of [`session_environment`] over any variables.
pub fn filter(variables: impl IntoIterator<Item = (String, String)>) -> IndexMap<String, String> {
    variables
        .into_iter()
        .filter(|(name, _)| {
            !PRIVATE.iter().any(|key| *key == name.as_str() || (cfg!(windows) && key.eq_ignore_ascii_case(name)))
        })
        .collect()
}

/// Replaces the session's client environment (`session.environment`).
pub async fn upload(
    client: &Client,
    session: &SessionID,
    variables: IndexMap<String, String>,
) -> Result<(), opencode_api::error::Error> {
    client.session_environment(&SessionEnvironmentInput { session_id: session.clone(), variables }).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    #[test]
    fn filters_the_same_session_variables_as_typescript() {
        #[derive(serde::Deserialize)]
        struct Fixture {
            input: IndexMap<String, String>,
            expected: IndexMap<String, String>,
        }

        let fixture: Fixture =
            serde_json::from_str(include_str!("../../../parity/fixtures/F.8/session-environment.json")).unwrap();
        let dropped: BTreeSet<_> =
            fixture.input.keys().filter(|key| !fixture.expected.contains_key(*key)).map(String::as_str).collect();
        assert_eq!(dropped, BTreeSet::from(PRIVATE));
        assert_eq!(filter(fixture.input), fixture.expected);
    }

    #[test]
    fn matches_private_names_case_insensitively_only_on_windows() {
        assert_eq!(filter([("jollicode_jolli_token".to_owned(), "secret".to_owned())]).is_empty(), cfg!(windows));
    }
}
