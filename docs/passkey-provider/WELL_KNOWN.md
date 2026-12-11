# Passkey mailbox relay discovery (`/.well-known/pubky-auth.json`)

This guide is for third-party websites integrating Pubky Ring passkey sign-in on iOS.

## What `/.well-known/pubky-auth.json` is

On iOS 18+, the browser does not pass the full WebAuthn challenge bytes to third-party passkey providers. Instead, the website encrypts the Pubky sign-in envelope using a key derived from the WebAuthn PRF input and posts it to an HTTP mailbox relay before calling `navigator.credentials.get()`.

Before fetching that encrypted envelope, Pubky Ring's iOS credential provider extension requests:

```text
https://<rpId>/.well-known/pubky-auth.json
```

This tells Ring which mailbox relay the website posted the envelope to.

> **Android does not use `/.well-known/pubky-auth.json`.** On Android, Credential Manager passes the full WebAuthn challenge directly to Pubky Ring, so no mailbox relay or well-known lookup is performed.

## Exact JSON shape

```json
{
  "mailboxRelay": "https://httprelay.example.com/inbox"
}
```

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `mailboxRelay` | `string` | Yes | Base HTTPS URL of the HTTP relay inbox where the page posts encrypted iOS sign-in envelopes (for example `https://httprelay.staging.pubky.app/inbox`). |

- `mailboxRelay` is the **only** field Ring reads from this file. Any additional keys are ignored, provided the entire response body is valid JSON within the size limit.
- The URL must satisfy Ring's relay policy (`PasskeyPolicy.isAllowedRelayURL`): `https://` scheme only, public host (no IP literals, `localhost`, `.local`, or `.internal`), no userinfo, no query string, and no fragment.
- The response body must not exceed **4,096 bytes**.

## Hosting requirements

`https://<rpId>/.well-known/pubky-auth.json` must be:

- **Publicly reachable without authentication**: do not put it behind HTTP Basic Auth, SSO gateways, or access rules that return `401` or `403`. Staging environments protected by nginx Basic Auth or reverse-proxy auth must explicitly exempt `/.well-known/pubky-auth.json`.
- **Served directly with HTTP `200` and no redirects**: do not redirect (`301`/`302`/`307`/`308`) to another path, host, or login page. Ring does not follow redirects on this request.
- **Served as `application/json`**: return a valid JSON object with `Content-Type: application/json` (do not fall through to an HTML single-page app index or login page).
- **Fast to respond**: Ring enforces a **5-second** timeout on the well-known request and disables cookies and local caching.

## Default fallback (HTTP 404)

Publishing `/.well-known/pubky-auth.json` is optional if your site uses Ring's default mailbox relay:

- When `https://<rpId>/.well-known/pubky-auth.json` returns **HTTP `404`**, Ring treats the site as having no custom config, falls back to **`https://httprelay.pubky.app/inbox`**, and displays a short notice in the extension sheet (`Using Ring's default relay (httprelay.pubky.app).`).
- Therefore, every site supporting iOS passkey sign-in must do one of the following:
  1. Post its encrypted iOS mailbox envelope to `https://httprelay.pubky.app/inbox` (and allow `/.well-known/pubky-auth.json` to return `404`), **or**
  2. Publish `/.well-known/pubky-auth.json` pointing to its chosen mailbox relay and post the encrypted envelope there.

## Mailbox relay vs. auth link `relay=`

The mailbox relay is **independent** of the `relay=` parameter inside the `pubkyauth://` sign-in link:

- **`mailboxRelay`** is only used on iOS to fetch the encrypted sign-in envelope before Ring shows the consent sheet.
- **`relay=`** inside the decrypted `pubkyauth://` URL is where Ring posts the signed grant approval after the user authorises sign-in (and where refusal reports are sent).

They can point to the same relay (the common case for staging and production) or to different relays.

## Failure behaviour

Only HTTP `404` falls back to `https://httprelay.pubky.app/inbox`. Every other error or invalid response **refuses immediately** — Ring does not guess the default relay and does not wait out the 10-second mailbox fetch timeout. Instead, the extension displays a short error banner long enough to read, cancels the passkey request (`ASExtensionError.failed`), and logs the `rpId`, outcome, and relay host or refusal reason via `os.Logger` (subsystem = extension bundle ID, category = `mailbox`).

| Well-known outcome | Ring behaviour | Extension UI notice / toast |
| --- | --- | --- |
| HTTP `200` + valid JSON + allowed `mailboxRelay` | Uses the named `mailboxRelay`. | None |
| HTTP `404` | Falls back to `https://httprelay.pubky.app/inbox`. | `Using Ring's default relay (httprelay.pubky.app).` |
| HTTP `401` or `403` | Refuses immediately (no mailbox fetch). | `Site relay config (/.well-known/pubky-auth.json) is password-protected or forbidden.` |
| HTTP `3xx` redirect (not followed), `5xx`, or other `4xx` | Refuses immediately. | `Site relay config returned HTTP <status>.` |
| Request timeout (> 5 s) | Refuses immediately. | `Timed out fetching site relay config.` |
| Network, TLS, DNS, or invalid host error | Refuses immediately. | `Could not reach site relay config.` |
| Response body > 4,096 bytes | Refuses immediately. | `Site relay config is too large.` |
| HTTP `200` with HTML (`text/html`) or invalid/non-object JSON | Refuses immediately (a redirect or SPA rewrite landing on HTML is never treated as `404`). | `Site relay config is not valid JSON.` |
| JSON object missing `mailboxRelay` (or empty/non-string) | Refuses immediately. | `Site relay config is missing mailboxRelay.` |
| `mailboxRelay` rejected by `PasskeyPolicy.isAllowedRelayURL` | Refuses immediately. | `Site relay config names an unsupported relay.` |

## Troubleshooting on staging

If iOS passkey sign-in fails immediately on a staging deployment with a `401` or `302` toast:

1. Check with `curl -i https://<staging-host>/.well-known/pubky-auth.json` (without credentials and without `-L`).
2. Confirm the status is `200 OK`, `Content-Type` is `application/json`, there is no `WWW-Authenticate` or `Location` header, and the body is `{"mailboxRelay":"https://..."}`.
3. On macOS with the iOS device connected, inspect Console.app or `log stream --predicate 'category == "mailbox"'` for the exact `rpId`, HTTP status/outcome, and refusal reason.
