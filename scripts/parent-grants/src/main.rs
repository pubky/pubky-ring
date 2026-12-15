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
    let [target, app] = args.as_slice() else {
        return Err("Run yarn e2e:ios parent-grants or yarn e2e:android parent-grants".into());
    };
    let client = PubkyHttpClient::testnet()?;
    let user = Keypair::random();
    let signer = Pubky::with_client(client.clone()).signer(user.clone());
    signer.signup(&HOMESERVER.try_into()?, None).await?;
    let holder = Keypair::random();
    let with_keys = request(&client, &holder, RELAY)?;
    let storage = request(&client, &holder, RELAY)?;
    let denied = request(&client, &holder, RELAY)?;
    let dismissed = request(&client, &holder, RELAY)?;

    let failed = request(&client, &holder, "http://127.0.0.1:1/inbox")?;
    run_flow(
        target,
        app,
        "approve",
        &[
            (
                "IMPORT_URL",
                format!("pubkyring://{}", hex::encode(user.secret_key())),
            ),
            ("WITH_KEYS_URL", with_keys.authorization_url().to_string()),
            ("STORAGE_ONLY_URL", storage.authorization_url().to_string()),
            ("DENIED_URL", denied.authorization_url().to_string()),
            ("DISMISSED_URL", dismissed.authorization_url().to_string()),
            ("FAILED_URL", failed.authorization_url().to_string()),
            (
                "INVALID_URL",
                "pubkyauth://parent_grant?cid=missing-keys".into(),
            ),
        ],
    )?;
    let wait = Duration::from_secs(15);
    let storage = timeout(wait, storage.await_parent_credential()).await??;
    let with_keys = timeout(wait, with_keys.await_parent_credential()).await??;
    for (parent, caps, keys) in [
        (&storage, STORAGE, vec![]),
        (&with_keys, REQUESTED, vec!["/priv/"]),
    ] {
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
    for unsigned in [denied, dismissed] {
        assert!(
            timeout(Duration::from_secs(2), unsigned.await_parent_credential())
                .await
                .is_err()
        );
    }
    println!("Verified signed scopes, holder binding, key delivery, denial and dismissal.");
    management::verify(&with_keys, &signer, &client, target, app).await
}

fn run_flow(target: &str, app: &str, step: &str, inputs: &[(&str, String)]) -> TestResult<()> {
    let flow =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../.maestro/flows/parent-grants.yaml");
    let mut maestro = Command::new("maestro");
    maestro.args([
        target,
        "test",
        "-e",
        &format!("APP_ID={app}"),
        "-e",
        &format!("GRANT_STEP={step}"),
    ]);
    for (key, value) in inputs {
        maestro.arg("-e").arg(format!("{key}={value}"));
    }
    if !maestro.arg(flow).status()?.success() {
        return Err(format!("Parent grant flow failed at {step}").into());
    }
    Ok(())
}
