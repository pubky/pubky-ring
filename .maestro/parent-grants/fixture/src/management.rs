use super::{request, run_flow, TestResult, RELAY};
use pubky::{ClientId, Keypair, Pubky, PubkyHttpClient, PubkyRedirectAuthFlow};

pub async fn verify(
    user: &Keypair,
    app: &str,
    device: &str,
    client: &PubkyHttpClient,
) -> TestResult<()> {
    let sdk = Pubky::with_client(client.clone());
    let signer = sdk.signer(user.clone());
    let flow = request(client, &Keypair::random(), RELAY)?;
    signer.approve_auth(flow.authorization_url()).await?;
    let parent = flow.await_parent_credential().await?;
    let first = child(&parent, client, "chat.example").await?;
    let sibling = child(&parent, client, "photos.example").await?;
    let direct = signer
        .signin_blocking(ClientId::new("independent.example")?)
        .await?;
    let inputs = [
        (
            "IMPORT_URL",
            format!("pubkyring://{}", hex::encode(user.secret_key())),
        ),
        ("PARENT_ID", parent.claims().jti.to_string()),
        (
            "CHILD_ID",
            first.as_grant().unwrap().grant_id().await.to_string(),
        ),
        (
            "SIBLING_ID",
            sibling.as_grant().unwrap().grant_id().await.to_string(),
        ),
        (
            "DIRECT_ID",
            direct.as_grant().unwrap().grant_id().await.to_string(),
        ),
    ];
    run_flow(device, app, "revoke-child.yaml", &inputs)?;
    assert!(first.revalidate().await?.is_none());
    assert!(sibling.revalidate().await?.is_some());
    assert!(direct.revalidate().await?.is_some());
    run_flow(device, app, "revoke-parent.yaml", &inputs)?;
    assert!(sibling.revalidate().await?.is_none());
    assert!(direct.revalidate().await?.is_some());
    println!("Verified individual revocation, parent cascade and direct grant access.");
    Ok(())
}

async fn child(
    parent: &pubky::ParentGrantCredential,
    client: &PubkyHttpClient,
    name: &str,
) -> TestResult<pubky::PubkySession> {
    let flow = PubkyRedirectAuthFlow::builder(
        &"/pub/app/:r".parse()?,
        ClientId::new(name)?,
        "https://app.example/callback",
        "https://accounts.example/authorize".parse()?,
    )
    .client(client.clone())
    .start()?;
    let callback = parent.issue_child(flow.request(), None).await?;
    Ok(flow.complete(&callback).await?)
}
