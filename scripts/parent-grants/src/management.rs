use super::{run_flow, TestResult};
use pubky::{
    ClientId, CredentialRefreshError, Error, ParentGrantCredential, PubkyHttpClient,
    PubkyRedirectAuthFlow, PubkySession, PubkySigner,
};

pub async fn verify(
    parent: &ParentGrantCredential,
    signer: &PubkySigner,
    client: &PubkyHttpClient,
    target: &str,
    app: &str,
) -> TestResult<()> {
    let first = child(parent, client, "chat.example").await?;
    let sibling = child(parent, client, "photos.example").await?;
    let direct = signer
        .signin_blocking(ClientId::new("independent.example")?)
        .await?;
    let inputs = [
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
    assert!(first.revalidate().await?.is_some());
    run_flow(target, app, "revoke-child", &inputs)?;
    assert_revoked(&first).await?;
    assert!(sibling.revalidate().await?.is_some());
    assert!(direct.revalidate().await?.is_some());
    run_flow(target, app, "revoke-parent", &inputs)?;
    assert_revoked(&sibling).await?;
    assert!(direct.revalidate().await?.is_some());
    println!("Verified individual revocation, parent cascade and direct grant access.");
    Ok(())
}

async fn assert_revoked(session: &PubkySession) -> TestResult<()> {
    match session.revalidate().await {
        Ok(None) => Ok(()),
        // A revoked child can also be rejected when the SDK tries to refresh it.
        Err(Error::CredentialRefresh(CredentialRefreshError::Request {
            status: Some(status),
        })) if status.as_u16() == 403 => Ok(()),
        Ok(Some(_)) => Err("The revoked grant can still access its session".into()),
        Err(error) => Err(error.into()),
    }
}

async fn child(
    parent: &ParentGrantCredential,
    client: &PubkyHttpClient,
    name: &str,
) -> TestResult<PubkySession> {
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
