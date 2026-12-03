# Passkey-Ready Hint (`pkh=1`)

When a user signs in to a relying web app (such as `pubky-app`) on mobile using a same-device `pubkyauth://` deeplink to Pubky Ring, the web app cannot otherwise tell whether Ring is already enabled as a system passkey provider on that device. This specification defines a minimal, opt-in, encrypted side-channel hint that lets Ring report a single boolean (`passkeyReady`) back to the relying app over the sign-in request's existing HTTP relay without altering `AuthToken`, the primary sign-in payload, or the UX for older clients.

## 1. Capability flag on `pubkyauth://`

- **Query parameter:** `pkh=1` (lowercase key `pkh`, exact value `1`).
- **When the relying app adds it:** Only when the relying app supports passkey sign-in **and** its stored per-device passkey state is not already `ready`.
- **When omitted:** Older relying apps, apps that do not support passkeys, and relying apps whose local state is already `ready` omit `pkh=1`. When `pkh=1` is absent, Ring performs no status lookup, no cryptography, and no HTTP request — behaviour is byte-for-byte identical to pre-hint Ring, so older relying apps never see orphaned relay entries.
- **Compatibility:** `pubky-sdk` (`SigninGrantParams::parse` / `SigninDeepLink::parse`) ignores unknown query keys, and `pubky-app`'s Android intent URL builder preserves query parameters verbatim.

## 2. Ring gating rules (fail-closed)

Ring sends a hint **only** when **all** of the following conditions hold:

1. **Same-device deeplink:** The auth request entered Ring as a deeplink (`source === 'deeplink'`). QR scans, clipboard pastes, and passkey ceremonies never send a hint.
2. **Sign-in succeeded:** `performAuth` returned `ok`. Failed, cancelled, or timed-out sign-ins never send a hint.
3. **Strict capability flag and link validation:** The `pubkyauth://` URL parses cleanly under Ring's strict query parser (no control characters or spaces, no `#` fragment, valid percent-encoding, no duplicate keys case-insensitively), targets a sign-in route (`signin_grant`, `signin`, or legacy root `pubkyauth:///?`), includes `pkh=1` verbatim, names an HTTPS relay accepted by `isAllowedRelayUrl` (no HTTP, userinfo, IP literals, localhost, query, fragment, or invalid ports), and carries a `secret` query parameter that base64url-decodes to exactly 32 bytes.
4. **Platform supports the passkey route:**
   - **iOS:** OS >= 18 with WebAuthn PRF support (`supported === true && prfSupported === true`).
   - **Android:** API >= 34 with Credential Manager provider support (`supported === true && prfSupported === true`).
5. **Known boolean enabled state:** Native `getProviderStatus()` returns `typeof enabled === 'boolean'`. If the OS cannot determine the enabled state (`enabled === null`) or the query fails, Ring sends nothing.

When eligible, Ring sends the hint for **both** `enabled === true` (`ready`) and `enabled === false` (`not-ready`) using an identical fixed-length encrypted body so the relay cannot distinguish the two states.

## 3. Wire format

All strings below are UTF-8 encoded. `||` denotes byte concatenation. `base64url` is RFC 4648 §5 URL-safe base64 without `=` padding.

### Constants

| Name | Value |
| --- | --- |
| Domain | `pubky-ring-passkey-hint-v1` |
| Version byte (`v`) | `0x01` |
| Channel label | `pubky-ring-passkey-hint-v1/channel` |
| HKDF `info` | `pubky-ring-passkey-hint-v1/key` |
| AES-GCM `aad` | `pubky-ring-passkey-hint-v1/aad` |
| Wire body length | `31` bytes (fixed) |

### Inputs

- `secret`: 32 raw bytes decoded from the `pubkyauth://` link's `secret` query parameter.
- `passkeyReady`: boolean (`true` -> `0x01`, `false` -> `0x00`).

### Channel ID and relay URL

```text
channel = base64url(SHA-256("pubky-ring-passkey-hint-v1/channel" || secret))
url     = "{relay without trailing '/'}/{channel}"
```

### Key derivation and AEAD sealing

```text
key       = HKDF-SHA256(ikm = secret, salt = empty (0 bytes), info = "pubky-ring-passkey-hint-v1/key", length = 32)
nonce     = 12 cryptographically random bytes (CSPRNG)
plaintext = [0x01, passkeyReady ? 0x01 : 0x00]   // 2 bytes
aad       = UTF8("pubky-ring-passkey-hint-v1/aad")
(ct, tag) = AES-256-GCM-Seal(key, nonce, plaintext, aad)   // ct: 2 bytes, tag: 16 bytes
body      = 0x01 || nonce (12) || ct (2) || tag (16)       // 31 bytes total
```

Ring seals natively using vetted platform primitives:

- **iOS:** Apple `CryptoKit` (`HKDF<SHA256>` + `AES.GCM`, random `AES.GCM.Nonce()`).
- **Android:** Android JCA/Conscrypt (`HmacSHA256` single-block RFC 5869 HKDF + `AES/GCM/NoPadding`, `SecureRandom`).

If native sealing fails or produces anything other than 31 bytes, Ring fails closed and sends nothing (never a plaintext fallback).

### Transport

- **Method:** `POST` to `url`.
- **Headers:** `Content-Type: application/octet-stream`.
- **Body:** Raw 31-byte `body`.
- **Redirects:** `redirect: 'error'` (any redirect is rejected).
- **Timeout:** `1500 ms` via `AbortController`.
- **Execution:** Fire-and-forget after `performAuth` succeeds; never blocks, throws, or alters auth or `x-success` callbacks. Any failure is silent; the relying app treats a missing or invalid hint as `not-ready`.

## 4. Relying app (`pubky-app`) WebCrypto reader

The relying app already holds the 32-byte `secret` and validated `relay` for the sign-in session. After the primary sign-in completes, it can do a single bounded, best-effort `GET` on `{relay}/{channel}` and decrypt the 31-byte body with standard WebCrypto:

```ts
const HINT_DOMAIN = 'pubky-ring-passkey-hint-v1';
const HINT_VERSION = 1;
const HINT_BODY_LENGTH = 31;

const enc = new TextEncoder();

const toBase64Url = (bytes: Uint8Array): string =>
	btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export const passkeyReadyHintChannel = async (secret: Uint8Array): Promise<string> => {
	const prefix = enc.encode(`${HINT_DOMAIN}/channel`);
	const input = new Uint8Array(prefix.length + secret.length);
	input.set(prefix, 0);
	input.set(secret, prefix.length);
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', input));
	return toBase64Url(digest);
};

export const openPasskeyReadyHint = async (
	secret: Uint8Array,
	body: Uint8Array,
): Promise<boolean | null> => {
	if (secret.length !== 32 || body.length !== HINT_BODY_LENGTH || body[0] !== HINT_VERSION) {
		return null;
	}
	try {
		const iv = body.slice(1, 13);
		const ciphertextWithTag = body.slice(13);
		const ikm = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
		const key = await crypto.subtle.deriveKey(
			{
				name: 'HKDF',
				hash: 'SHA-256',
				salt: new Uint8Array(0),
				info: enc.encode(`${HINT_DOMAIN}/key`),
			},
			ikm,
			{ name: 'AES-GCM', length: 256 },
			false,
			['decrypt'],
		);
		const plaintext = new Uint8Array(
			await crypto.subtle.decrypt(
				{
					name: 'AES-GCM',
					iv,
					additionalData: enc.encode(`${HINT_DOMAIN}/aad`),
				},
				key,
				ciphertextWithTag,
			),
		);
		if (
			plaintext.length !== 2 ||
			plaintext[0] !== HINT_VERSION ||
			(plaintext[1] !== 0x00 && plaintext[1] !== 0x01)
		) {
			return null;
		}
		return plaintext[1] === 0x01;
	} catch {
		return null;
	}
};
```

## 5. Deterministic test vectors

Canonical machine-readable vectors live in `__tests__/fixtures/passkey/vectors.json` under `readyHint` (generated by `node scripts/passkey/generate-vectors.js` using `scripts/passkey/protocol-reference.js`).

| Field | Value |
| --- | --- |
| `relay` | `https://httprelay.staging.pubky.app/inbox/` |
| `secret` (hex, 32 bytes) | `505152535455565758595a5b5c5d5e5f606162636465666768696a6b6c6d6e6f` |
| `secret` (base64url) | `UFFSU1RVVldYWVpbXF1eX2BhYmNkZWZnaGlqa2xtbm8` |
| `channel` | `xyxcp9fgEBH7ugcBItBaEb63sldJIn2QxdxadJ9ptnk` |
| `url` | `https://httprelay.staging.pubky.app/inbox/xyxcp9fgEBH7ugcBItBaEb63sldJIn2QxdxadJ9ptnk` |
| `key` (HKDF-SHA256, hex) | `d359a77975c826292e89a2948512b22304608d5d0f23dcf223e4f073a76ae82b` |
| `aad` (hex) | `7075626b792d72696e672d706173736b65792d68696e742d76312f616164` |
| `ready` (`true`) nonce (hex) | `606162636465666768696a6b` |
| `ready` (`true`) plaintext (hex) | `0101` |
| `ready` (`true`) body (hex, 31 bytes) | `01606162636465666768696a6bfe68ae7127c1382bc7ca9770c843eabb060b` |
| `notReady` (`false`) nonce (hex) | `707172737475767778797a7b` |
| `notReady` (`false`) plaintext (hex) | `0100` |
| `notReady` (`false`) body (hex, 31 bytes) | `01707172737475767778797a7b2400440d1ea36668e8d7d5fb870772393243` |

## 6. Security considerations

1. **UX-only signal:** The hint is strictly a UI ordering hint for which sign-in button the relying app surfaces first. It must never relax consent, grant scope checks, user verification (UV), RP/origin validation, or the refusal-report path. A missing, delayed, or forged hint can at worst affect button presentation; the subsequent passkey ceremony still enforces full OS WebAuthn RP/origin binding and user verification.
2. **Single-boolean, fixed-size encrypted payload:** The plaintext encodes only version (`0x01`) and one boolean (`0x00` or `0x01`), sealed with AES-256-GCM under a domain-separated HKDF-SHA256 key to a fixed 31-byte body. Neither the HTTP relay nor a passive network observer can distinguish `ready` from `not-ready` by payload length or content, and Ring sends both states when gated in so the presence of a POST does not leak the boolean either.
3. **No plaintext query leakage, logs, or analytics:** The boolean is never placed in `x-success` or any callback URL query string, and Ring never logs `passkeyReady`, `secret`, `channel`, or the hint URL in JavaScript, Swift, or Kotlin.
4. **Domain separation and zero new secrets or deep links:** No `AuthToken`, grant signing flow, keychain storage, or URL-scheme/intent-filter registration is modified. Channel derivation (`.../channel`), key derivation (`.../key`), and AAD (`.../aad`) are cryptographically domain-separated from the primary `pubkyauth://` relay channel and encryption key derived from `secret`.
5. **SSRF, parser smuggling, and redirect defences preserved:** Hint dispatch reuses PR #419's strict query parser (`parsePubkyAuthQuery`, rejecting control characters, fragments, invalid percent-encoding, and duplicate keys), strict relay allowlist (`isAllowedRelayUrl`, requiring HTTPS public DNS hostnames without userinfo, IP literals, localhost, queries, or fragments), `redirect: 'error'` plus `res.redirected` rejection, and fail-closed native sealing.
6. **Non-blocking failure model:** Because the hint runs fire-and-forget with a 1.5 s timeout after `performAuth` succeeds, a slow, unreachable, or misbehaving relay cannot stall or break sign-in.
