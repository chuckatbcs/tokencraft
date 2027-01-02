//! Optional paired check against the proposed Wallet producer. All connections
//! are loopback-only. No deployed service credentials reach the child process.
use super::{linked_balance, reads::history_page, ApiError, Owner, Settings, WalletPageQuery};
use reqwest::{Client, Url};
use std::{env, path::PathBuf, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, BufReader},
    process::Command,
    time::timeout,
};

#[tokio::test]
#[ignore = "make test-wallet requires a trusted Wallet checkout with Node 24 dependencies"]
async fn wallet_reader_contract() {
    let fixture =
        PathBuf::from(env::var_os("CRAFT_WALLET_ROOT").unwrap()).join("scripts/reader-fixture.mjs");
    let mut child = Command::new("node")
        .env_clear()
        .env("PATH", env::var_os("PATH").unwrap())
        .arg(fixture)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    #[derive(serde::Deserialize)]
    struct Fixture {
        port: u16,
        secret: String,
    }
    let mut input = BufReader::new(child.stdout.take().unwrap()).lines();
    let line = timeout(Duration::from_secs(30), input.next_line())
        .await
        .unwrap()
        .unwrap()
        .expect("Wallet fixture did not start");
    let setup: Fixture = serde_json::from_str(&line).unwrap();
    let origin = Url::parse(&format!("http://127.0.0.1:{}", setup.port)).unwrap();
    let wallet = Settings {
        origin: origin.clone(),
        console: origin,
        key: setup.secret,
        read_only: true,
        http: Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap(),
    };
    let owner = Owner {
        linked_subject: "https://example.test/realms/artcraft#c1111111-1111-4111-8111-111111111111"
            .into(),
        user_id: "local-user".into(),
        account: "fixture".into(),
    };
    assert!(matches!(
        linked_balance(&wallet, "not-owner", &owner.linked_subject).await,
        Err(ApiError::Forbidden(_))
    ));
    let balance = linked_balance(&wallet, &owner.user_id, &owner.linked_subject)
        .await
        .unwrap();
    assert_eq!(balance.available_usd_units, "9007199254740993");
    let mut page = WalletPageQuery {
        account_id: None,
        project_id: None,
        limit: Some(1),
        before: None,
    };
    let first = history_page(&wallet, &owner, &page).await.unwrap();
    assert_eq!(first.entries.len(), 1);
    assert_eq!(first.entries[0].delta_usd_units, "-1");
    assert_eq!(first.entries[0].reference.as_deref(), Some("job-fixture"));
    assert_eq!(first.next.as_ref(), Some(&first.entries[0].id));
    page.before = first.next;
    let last = history_page(&wallet, &owner, &page).await.unwrap();
    assert_eq!(last.entries.len(), 1);
    assert_eq!(last.entries[0].delta_usd_units, "9007199254740994");
    assert_eq!(last.entries[0].reference, None);
    assert_eq!(last.next, None);
    drop(wallet);
    drop(child.stdin.take());
    assert!(timeout(Duration::from_secs(10), child.wait())
        .await
        .unwrap()
        .unwrap()
        .success());
}
