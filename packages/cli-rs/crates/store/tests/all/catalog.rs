use std::sync::{Arc, Mutex};
use std::time::Duration;

use opencode_api::generated::{
    AbsolutePath, IntegrationModelCatalogStatus, LocationPublicInfo, ModelRef, ProviderID, SessionID,
};
use opencode_store::{catalog, target};
use serde_json::json;

use super::common::{Reply, Req, client, handler, ok};

fn server(statuses: &[&str], enabled: bool) -> (opencode_api::client::Client, Arc<Mutex<Vec<String>>>) {
    let statuses: Vec<_> = statuses.iter().map(|status| status.to_string()).collect();
    let requests = Arc::new(Mutex::new(Vec::new()));
    let seen = requests.clone();
    let polls = Arc::new(Mutex::new(0_usize));
    let client = client(handler(move |request: Req| {
        seen.lock().unwrap().push(format!("{} {}", request.method, request.path));
        let location =
            json!({"directory":"/project", "project":{"id":"project","directory":"/project","canonical":"/project"}});
        let entry = |status: &str| {
            json!({
                "id":"jolli", "name":"Jolli", "methods":[], "connections":[],
                "experimental":{"modelCatalog":{"providerIDs":["jolli-openai"],"generation":"one","status":status,"error":{"code":"unavailable","message":"Unavailable"}}}
            })
        };
        let reply = match request.path.as_str() {
            "/api/location" => ok(location.clone()),
            "/api/experimental/flag" => ok(json!({"location":location,"data":{"jolli_login":enabled}})),
            "/api/plugin" => Reply::Text(404, "Not found".into()),
            "/api/config" => ok(json!([])),
            "/api/agent" => ok(json!({"location":location,"data":[]})),
            "/api/model/default" => ok(json!({"location":location,"data":{
                "id":"chat","providerID":"ordinary","modelID":"chat","name":"Chat","package":"@opencode/ai/providers/openai",
                "capabilities":{"tools":true,"input":["text"],"output":["text"]},"variants":[],
                "time":{"released":0},"cost":[],"status":"active","enabled":true,"limit":{"context":8192,"output":2048}
            }})),
            "/api/integration/jolli" | "/api/integration/JOLLI" => {
                let poll = *polls.lock().unwrap();
                match statuses.get(poll.saturating_sub(1)).filter(|status| status.as_str() != "absent") {
                    Some(status) => ok(json!({"location":location,"data":entry(status)})),
                    None => Reply::Json(
                        404,
                        json!({"_tag":"IntegrationNotFoundError","integrationID":"jolli","message":"Not found"}),
                    ),
                }
            }
            "/api/integration" => {
                let mut poll = polls.lock().unwrap();
                let status = statuses
                    .get(*poll)
                    .or_else(|| statuses.last())
                    .filter(|status| status.as_str() != "absent")
                    .cloned();
                *poll += 1;
                ok(json!({"location":location,"data":status.map(|status| vec![entry(&status)]).unwrap_or_default()}))
            }
            "/api/provider/jolli-openai" => Reply::Json(
                404,
                json!({"_tag":"ProviderNotFoundError","providerID":"jolli-openai","message":"Not found"}),
            ),
            "/api/session/ses_resume" => ok(json!({"data":{
                "id":"ses_resume","projectID":"project","title":"Session","location":{"directory":"/project"},"cost":0,
                "tokens":{"input":0,"output":0,"reasoning":0,"cache":{"read":0,"write":0}},"time":{"created":1,"updated":1}
            }})),
            _ => Reply::Text(599, "Unexpected request".into()),
        };
        async move { reply }
    }));
    (client, requests)
}

fn input() -> target::Preparation {
    target::Preparation {
        location: LocationPublicInfo { directory: AbsolutePath("/project".into()), ..Default::default() },
        session: None,
        model: Some(ModelRef {
            provider_id: ProviderID("jolli-openai".into()),
            id: "fixture".into(),
            ..Default::default()
        }),
        agent: None,
    }
}

#[tokio::test(start_paused = true)]
async fn authentication_waits_for_registration_without_waiting_for_the_directory() {
    let (client, _) = server(&["absent", "loading"], true);
    let started = tokio::time::Instant::now();
    let integration = catalog::integration(&client, None, "JOLLI/", |_| true).await.unwrap();
    assert_eq!(integration.id.0, "jolli");
    assert_eq!(started.elapsed(), Duration::from_millis(25));
    assert_eq!(integration.experimental.unwrap().model_catalog.unwrap().status, IntegrationModelCatalogStatus::Loading);
}

#[tokio::test(start_paused = true)]
async fn authentication_waits_for_a_method_added_after_its_integration_registers() {
    let polls = Arc::new(Mutex::new(0_usize));
    let client = client(handler(move |request: Req| {
        let mut poll = polls.lock().unwrap();
        *poll += 1;
        let methods = if *poll < 3 { json!([]) } else { json!([{"id":"browser","type":"oauth","label":"Browser"}]) };
        let reply = match request.path.as_str() {
            "/api/integration/openai" => ok(json!({"location":{"directory":"/project"},"data":{
                "id":"openai","name":"OpenAI","methods":methods,"connections":[]
            }})),
            _ => Reply::Text(599, "Unexpected request".into()),
        };
        async move { reply }
    }));
    let started = tokio::time::Instant::now();
    let integration =
        catalog::integration(&client, None, "openai", |integration| !integration.methods.is_empty()).await.unwrap();
    assert_eq!(integration.methods.len(), 1);
    assert_eq!(started.elapsed(), Duration::from_millis(50));
}

#[tokio::test(start_paused = true)]
async fn bounds_a_missing_authentication_integration() {
    let (client, _) = server(&[], true);
    let started = tokio::time::Instant::now();
    assert_eq!(
        catalog::integration(&client, None, "jolli", |_| true).await.unwrap_err().to_string(),
        "Integration not found: jolli"
    );
    assert_eq!(started.elapsed(), Duration::from_secs(5));
}

#[tokio::test(start_paused = true)]
async fn waits_for_a_loading_directory_before_allowing_run() {
    let (client, requests) = server(&["loading", "ready"], true);
    let started = tokio::time::Instant::now();
    let prepared = catalog::prepare(&client, input()).await.unwrap();
    assert_eq!(prepared.model, input().model);
    assert_eq!(started.elapsed(), Duration::from_millis(25));
    assert!(requests.lock().unwrap().iter().all(|request| request.starts_with("GET ")));
}

#[tokio::test(start_paused = true)]
async fn a_failed_directory_does_not_create_or_fork_sessions() {
    for session in [None, Some(SessionID("ses_resume".into()))] {
        let (client, requests) = server(&["failed"], true);
        let result = target::resolve_session_target(
            &client,
            target::TargetInput {
                directory: Some("/project".into()),
                fork: session.is_some(),
                session,
                model: input().model,
                ..Default::default()
            },
            |input| catalog::prepare(&client, input),
        )
        .await;
        assert!(matches!(result, Err(target::TargetError::Prepare(_))));
        assert!(requests.lock().unwrap().iter().all(|request| request.starts_with("GET ")));
    }
}

#[tokio::test(start_paused = true)]
async fn bounds_cold_directory_waiting_and_skips_disabled_product_providers() {
    let (client, _) = server(&[], true);
    let started = tokio::time::Instant::now();
    let error = catalog::prepare(&client, input()).await.unwrap_err();
    assert!(matches!(error, target::TargetError::Prepare(_)));
    assert_eq!(error.to_string(), "Timed out waiting for model catalog for jolli-openai");
    assert_eq!(started.elapsed(), Duration::from_secs(60));
    let (client, _) = server(&[], false);
    let started = tokio::time::Instant::now();
    assert!(catalog::prepare(&client, input()).await.is_ok());
    assert_eq!(started.elapsed(), Duration::ZERO);
}

#[tokio::test(start_paused = true)]
async fn optional_failed_directories_do_not_block_listing_or_implicit_run() {
    let (client, requests) = server(&["failed"], true);
    catalog::list_ready(&client, &input().location).await.unwrap();
    let mut implicit = input();
    implicit.model = None;
    catalog::prepare(&client, implicit).await.unwrap();
    assert!(requests.lock().unwrap().iter().any(|request| request == "GET /api/model/default"));
}

#[tokio::test(start_paused = true)]
async fn optional_directories_that_never_settle_expire_without_failing_listing_or_implicit_run() {
    for statuses in [&["loading"][..], &[][..]] {
        let (client, requests) = server(statuses, true);
        let started = tokio::time::Instant::now();
        catalog::list_ready(&client, &input().location).await.unwrap();
        assert_eq!(started.elapsed(), Duration::from_secs(20));
        let mut implicit = input();
        implicit.model = None;
        let started = tokio::time::Instant::now();
        catalog::prepare(&client, implicit).await.unwrap();
        assert_eq!(started.elapsed(), Duration::from_secs(20));
        assert!(requests.lock().unwrap().iter().any(|request| request == "GET /api/model/default"));
    }
}

#[tokio::test(start_paused = true)]
async fn a_selected_directory_waits_past_the_optional_budget_for_the_server_verdict() {
    // The server fails a held refresh at its 45-second deadline; one poll every 25 milliseconds until then.
    let mut statuses = vec!["loading"; 45_000 / 25];
    statuses.push("failed");
    let (client, requests) = server(&statuses, true);
    let started = tokio::time::Instant::now();
    let error = catalog::prepare(&client, input()).await.unwrap_err();
    assert_eq!(error.to_string(), "Model catalog for jolli failed: Unavailable");
    assert!(started.elapsed() >= Duration::from_secs(45));
    assert!(started.elapsed() < Duration::from_secs(60));
    assert!(requests.lock().unwrap().iter().all(|request| request.starts_with("GET ")));
}
