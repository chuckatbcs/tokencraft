use db_queries::{
    accounts::{create_account, NewAccount},
    gateway_chat_presets::{append, get, list, versions, NewVersion},
    gateway_projects::create_project,
    gateway_requests::RequestScope,
};
use ids::{GatewayProjectId, UserId};

#[tokio::test]
async fn latest_preset_advances_without_modifying_earlier_scoped_versions() {
    let pool = db::test_fixtures::create_test_pool().await;
    let mut tx = pool.begin().await.unwrap();
    let account = create_account(
        &mut *tx,
        NewAccount {
            name: None,
            placeholder_business_name: "Preset fixture",
        },
    )
    .await
    .unwrap();
    let project = GatewayProjectId::generate();
    let other_project = GatewayProjectId::generate();
    for id in [&project, &other_project] {
        create_project(&mut *tx, &account.id, id, "Test project")
            .await
            .unwrap();
    }
    let scope = RequestScope {
        account: &account.id,
        project: &project,
        client_ref: None,
    };
    let other_scope = RequestScope {
        project: &other_project,
        ..scope
    };
    let bound = RequestScope {
        client_ref: Some("test-client"),
        ..scope
    };
    let actor = UserId::generate();
    let revision = |slug, expected_revision, system_message| NewVersion {
        slug,
        expected_revision,
        model: "fixture-chat",
        fallback_models: &[],
        provider_routing: None,
        system_message: Some(system_message),
        temperature: Some(0.0),
        top_p: None,
        created_by: actor.as_str(),
    };
    assert!(append(
        &mut *tx,
        scope,
        revision("writer", 1, "Missing predecessor")
    )
    .await
    .unwrap()
    .is_none());
    assert_eq!(
        append(&mut *tx, scope, revision("writer", 0, "Initial"))
            .await
            .unwrap()
            .unwrap()
            .revision,
        1
    );
    assert!(append(&mut *tx, scope, revision("writer", 0, "Duplicate"))
        .await
        .unwrap()
        .is_none());
    assert_eq!(
        append(&mut *tx, scope, revision("writer", 1, "Refined"))
            .await
            .unwrap()
            .unwrap()
            .revision,
        2
    );
    assert!(append(&mut *tx, scope, revision("writer", 1, "Stale edit"))
        .await
        .unwrap()
        .is_none());

    let latest = get(&mut *tx, scope, "writer", None).await.unwrap().unwrap();
    let first = get(&mut *tx, scope, "writer", Some(1))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(latest.system_message.as_deref(), Some("Refined"));
    assert_eq!(first.system_message.as_deref(), Some("Initial"));
    assert_eq!(first.temperature, Some(0.0));
    assert_eq!(
        versions(&mut *tx, scope, "writer", Some(2), 2)
            .await
            .unwrap()[0]
            .revision,
        1
    );
    assert!(get(&mut *tx, other_scope, "writer", None)
        .await
        .unwrap()
        .is_none());
    assert!(get(&mut *tx, bound, "writer", None)
        .await
        .unwrap()
        .is_none());
    assert!(
        append(&mut *tx, bound, revision("writer", 2, "Client edit"))
            .await
            .unwrap()
            .is_none()
    );
    assert!(list(&mut *tx, bound, None, 3).await.unwrap().is_empty());

    append(
        &mut *tx,
        other_scope,
        revision("writer", 0, "Other project"),
    )
    .await
    .unwrap()
    .unwrap();
    append(&mut *tx, scope, revision("reviewer", 0, "Review"))
        .await
        .unwrap()
        .unwrap();
    let current = list(&mut *tx, scope, Some("reviewer"), 2).await.unwrap();
    assert_eq!(current.len(), 1);
    assert_eq!(
        (current[0].slug.as_str(), current[0].revision),
        ("writer", 2)
    );
}
