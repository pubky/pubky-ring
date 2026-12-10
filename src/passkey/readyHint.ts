import { Buffer } from 'buffer';
import { sha256 } from '@noble/hashes/sha2';
import { base64UrlDecode, base64UrlEncode } from './envelope';
import {
	getPasskeyProviderStatus,
	isPasskeyPrfPlatformSupported,
	postPasskeyRelayBytes,
	sealPasskeyReadyHint,
	type PasskeyProviderStatus,
} from './native';
import { isAllowedRelayUrl, parsePubkyAuthQuery } from './policy';

/**
 * Encrypted sibling-channel `passkeyReady` hint (docs/passkey-ready-hint.md).
 *
 * After a same-device deeplink sign-in succeeds, if the relying app opted in via
 * `pkh=1` on the `pubkyauth://` link and this device supports the passkey route
 * (iOS >= 18 with PRF, or Android API >= 34) with a known boolean enabled state,
 * Ring posts a fixed-size 31-byte AES-256-GCM payload to a domain-separated channel
 * on the request's own HTTPS relay. Without `pkh=1`, Ring does nothing.
 */
export const PASSKEY_READY_HINT_DOMAIN = 'pubky-ring-passkey-hint-v1';
export const PASSKEY_READY_HINT_VERSION = 1;
export const PASSKEY_READY_HINT_FLAG_PARAM = 'pkh';
export const PASSKEY_READY_HINT_FLAG_VALUE = '1';
export const PASSKEY_READY_HINT_BODY_LENGTH = 31;
export const PASSKEY_READY_HINT_TIMEOUT_MS = 1500;

export interface PasskeyReadyHintTarget {
	url: string;
	secret: string;
}

export type SealPasskeyReadyHintFn = typeof sealPasskeyReadyHint;
export type PostPasskeyReadyHintBytesFn = typeof postPasskeyRelayBytes;

export const passkeyReadyHintChannel = (secret: Uint8Array): string =>
	base64UrlEncode(
		sha256(
			Buffer.concat([Buffer.from(`${PASSKEY_READY_HINT_DOMAIN}/channel`, 'utf8'), Buffer.from(secret)]),
		),
	);

/**
 * Extracts the validated hint relay URL and canonical base64url 32-byte `secret`
 * from a `pubkyauth://` sign-in URL. Fails closed (returns null) unless the
 * capability flag `pkh=1` is present, the route is a sign-in route, the relay
 * passes `isAllowedRelayUrl`, and `secret` decodes to 32 bytes.
 */
export const parsePasskeyReadyHintTarget = (authUrl: string): PasskeyReadyHintTarget | null => {
	const parsed = parsePubkyAuthQuery(authUrl);
	if (!parsed) return null;
	if (parsed.route !== 'signin_grant' && parsed.route !== 'signin' && parsed.route !== '') {
		return null;
	}
	if (parsed.params.get(PASSKEY_READY_HINT_FLAG_PARAM) !== PASSKEY_READY_HINT_FLAG_VALUE) {
		return null;
	}
	const relay = parsed.params.get('relay');
	const rawSecret = parsed.params.get('secret');
	if (!relay || !isAllowedRelayUrl(relay) || !rawSecret) return null;
	try {
		const secretBytes = base64UrlDecode(rawSecret);
		if (secretBytes.length !== 32) return null;
		return {
			url: `${relay.replace(/\/+$/, '')}/${passkeyReadyHintChannel(secretBytes)}`,
			secret: base64UrlEncode(secretBytes),
		};
	} catch {
		return null;
	}
};

/**
 * Publishes an encrypted `passkeyReady` hint fire-and-forget after a same-device
 * deeplink sign-in succeeds. Never throws and never blocks or alters auth.
 */
export const publishPasskeyReadyHint = async ({
	authUrl,
	isDeeplink,
	timeoutMs = PASSKEY_READY_HINT_TIMEOUT_MS,
	fetchImpl,
	postRelayBytes = postPasskeyRelayBytes,
	getProviderStatus = getPasskeyProviderStatus,
	sealHint = sealPasskeyReadyHint,
	isPlatformSupported = isPasskeyPrfPlatformSupported,
}: {
	authUrl: string;
	isDeeplink?: boolean;
	timeoutMs?: number;
	fetchImpl?: typeof fetch;
	postRelayBytes?: PostPasskeyReadyHintBytesFn;
	getProviderStatus?: () => Promise<PasskeyProviderStatus>;
	sealHint?: SealPasskeyReadyHintFn;
	isPlatformSupported?: () => boolean;
}): Promise<boolean> => {
	if (!isDeeplink) return false;
	const target = parsePasskeyReadyHintTarget(authUrl);
	if (!target) return false;
	if (!isPlatformSupported()) return false;

	let status: PasskeyProviderStatus;
	try {
		status = await getProviderStatus();
	} catch {
		return false;
	}
	if (!status.supported || !status.prfSupported || typeof status.enabled !== 'boolean') {
		return false;
	}

	let sealed: Uint8Array | null;
	try {
		sealed = await sealHint({ secret: target.secret, passkeyReady: status.enabled });
	} catch {
		return false;
	}
	if (!sealed || sealed.length !== PASSKEY_READY_HINT_BODY_LENGTH) return false;

	if (!fetchImpl) {
		try {
			return await postRelayBytes({ url: target.url, body: sealed, timeoutMs });
		} catch {
			return false;
		}
	}

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const res = await fetchImpl(target.url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/octet-stream' },
			body: sealed,
			redirect: 'error',
			signal: controller.signal,
		});
		if (!res.ok || res.redirected) return false;
		if (res.url && res.url !== target.url) return false;
		return true;
	} catch {
		return false;
	} finally {
		clearTimeout(timer);
	}
};
