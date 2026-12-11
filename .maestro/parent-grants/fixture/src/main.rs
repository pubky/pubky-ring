//! Disposable holder for the on-device Ring flow. All traffic uses the local testnet.
mod management;

use pubky::{AuthFlowKind, ClientId, Keypair, Pubky, PubkyGrantAuthFlow, PubkyHttpClient};
use std::{env, error::Error, path::Path, process::Command, time::Duration};
use tokio::time::timeout;

type TestResult<T> = Result<T, Box<dyn Error>>;

const HOMESERVER: &str = "8pinxxgqs41n4aididenw5apqp1urfmzdztr8jt4abrkdn435ewo";
const RELAY: &str = "http://127.0.0.1:15412/inbox";
const REQUESTED: &str = "/pub/:rw,/priv/:rwe";
const STORAGE: &str = "/pub/:rw,/priv/:rw";

fn request(
    client: &PubkyHttpClient,
    holder: &Keypair,
    relay: &str,
) -> TestResult<PubkyGrantAuthFlow> {
    Ok(PubkyGrantAuthFlow::builder(
        &REQUESTED.parse()?,
        AuthFlowKind::signin(),
        ClientId::new("accounts.example")?,
    )
    .parent_grant()
    .client_keypair(holder.clone())
    .client(client.clone())
    .relay(relay.parse()?)
    .start()?)
}

#[tokio::main]
async fn main() -> TestResult<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    if !(2..=3).contains(&args.len()) {
        return Err("Usage: ring-grant-fixture <ios|android> <device-id> [manage]".into());
    }
    let platform = &args[0];
    let device = &args[1];
    let app = match platform.as_str() {
        "ios" => "app.pubkyring",
        "android" => "to.pubky.ring",
        _ => return Err("Expected ios or android".into()),
    };
    let client = PubkyHttpClient::testnet()?;
    let user = Keypair::random();
    let signer = Pubky::with_client(client.clone()).signer(user.clone());
    signer.signup(&HOMESERVER.try_into()?, None).await?;
    if let Some(mode) = args.get(2) {
        if mode != "manage" {
            return Err("Expected manage".into());
        }
        return management::verify(&user, app, device, &client).await;
    }
    let holder = Keypair::random();
    let with_keys = request(&client, &holder, RELAY)?;
    let storage = request(&client, &holder, RELAY)?;
    let denied = request(&client, &holder, RELAY)?;

    let failed = request(&client, &holder, "http://127.0.0.1:1/inbox")?;
    run_flow(
        device,
        app,
        "approve.yaml",
        &[
            (
                "IMPORT_URL",
                format!("pubkyring://{}", hex::encode(user.secret_key())),
            ),
            ("WITH_KEYS_URL", with_keys.authorization_url().to_string()),
            ("STORAGE_ONLY_URL", storage.authorization_url().to_string()),
            ("DENIED_URL", denied.authorization_url().to_string()),
            ("FAILED_URL", failed.authorization_url().to_string()),
            (
                "INVALID_URL",
                "pubkyauth://parent_grant?cid=missing-keys".into(),
            ),
        ],
    )?;
    for (flow, caps, keys) in [
        (storage, STORAGE, vec![]),
        (with_keys, REQUESTED, vec!["/priv/"]),
    ] {
        let parent = timeout(Duration::from_secs(15), flow.await_parent_credential()).await??;
        assert_eq!(parent.claims().iss, user.public_key());
        assert_eq!(parent.claims().cnf, holder.public_key());
        assert_eq!(
            parent.claims().caps,
            caps.parse::<pubky::Capabilities>()?.as_slice()
        );
        assert_eq!(
            parent
                .encryption_keys()
                .scopes()
                .map(ToString::to_string)
                .collect::<Vec<_>>(),
            keys
        );
    }
    assert!(
        timeout(Duration::from_secs(2), denied.await_parent_credential())
            .await
            .is_err()
    );
    println!("Verified signed scopes, holder binding, key delivery and denial on {platform}.");
    Ok(())
}

fn run_flow(device: &str, app: &str, file: &str, inputs: &[(&str, String)]) -> TestResult<()> {
    let directory = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let mut maestro = Command::new("maestro");
    maestro.args(["--device", device, "test", "-e", &format!("APP_ID={app}")]);
    for (key, value) in inputs {
        maestro.arg("-e").arg(format!("{key}={value}"));
    }
    if !maestro.arg(directory.join(file)).status()?.success() {
        return Err(format!("Ring flow failed: {file}").into());
    }
    Ok(())
}
