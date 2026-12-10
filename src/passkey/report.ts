import { Buffer } from 'buffer';
import { sha256 } from '@noble/hashes/sha2';
import { base64UrlDecode, base64UrlEncode, decodeEnvelope, hasEnvelopeBase64Prefix } from './envelope';
import { cancelPasskeyRequest, postPasskeyRelayBytes, sealPasskeyReport } from './native';
import { isAllowedRelayUrl, parsePubkyAuthLink } from './policy';
import type { PasskeyRequestError } from './request';

export { isAllowedRelayUrl };

/**
 * Encrypted refusal reports. WebAuthn gives the page only NotAllowedError (Safari) or
 * NotReadableError (Chrome) when Ring refuses, so Ring cancels the ceremony first and then
 * posts a best-effort encrypted refusal report to the request's own relay on a channel
 * derived from the envelope nonce.
 *
 * The payload is sealed to the request's X25519 `epk` using RFC 9180 HPKE Base mode
 * (DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, AES-256-GCM) with AAD binding the envelope nonce
 * and rpId. Encryption hides the reason from the relay and passive observers, but cannot
 * prevent forgery because `epk` is public in the envelope; the page treats reports strictly
 * as untrusted UX hints, never as an authentication signal.
 *
 * Twin of ios/PubkyRingCredentialProvider/PasskeyReport.swift,
 * android/.../PubkyReportCrypto.kt, and scripts/passkey/protocol-reference.js.
 */
export const REPORT_DOMAIN = 'pubky-ring-webauthn-report-v1';
export const REPORT_TIMEOUT_MS = 1500;

export type PasskeyRefusalReason = PasskeyRequestError | 'approval_failed';

export interface RefusalReportTarget {
	url: string;
	epk: string;
	nonce: Uint8Array;
}

export type SealRefusalReportFn = typeof sealPasskeyReport;
export type PostRefusalReportBytesFn = typeof postPasskeyRelayBytes;

export const reportChannel = (nonce: Uint8Array): string =>
	base64UrlEncode(
		sha256(Buffer.concat([Buffer.from(`${REPORT_DOMAIN}/channel`, 'utf8'), Buffer.from(nonce)])),
	);

/**
 * Extracts the validated relay channel URL and recipient X25519 `epk` from a base64url envelope.
 * Fails closed (returns null) if the relay URL is disallowed or no 32-byte `epk` is present.
 */
export const reportTargetFor = (envelope64: string): RefusalReportTarget | null => {
	if (!hasEnvelopeBase64Prefix(envelope64)) return null;
	try {
		const envelope = decodeEnvelope(base64UrlDecode(envelope64));
		const link = parsePubkyAuthLink(envelope.url);
		const relay = link?.relay;
		const epk = link?.ephemeralPublicKey;
		if (!relay || !isAllowedRelayUrl(relay) || !epk) return null;
		const epkBytes = base64UrlDecode(epk);
		if (epkBytes.length !== 32) return null;
		return {
			url: `${relay.replace(/\/+$/, '')}/${reportChannel(envelope.nonce)}`,
			epk,
			nonce: envelope.nonce,
		};
	} catch {
		return null;
	}
};

/** Where to report a refusal of this base64url envelope: only to an allowed https relay with a valid epk. */
export const reportUrlFor = (envelope64: string): string | null => reportTargetFor(envelope64)?.url ?? null;

export const postRefusalReport = async (
	target: RefusalReportTarget,
	{
		rpId,
		reason,
		timeoutMs = REPORT_TIMEOUT_MS,
		fetchImpl,
		postRelayBytes = postPasskeyRelayBytes,
		sealReport = sealPasskeyReport,
	}: {
		rpId: string;
		reason: PasskeyRefusalReason;
		timeoutMs?: number;
		fetchImpl?: typeof fetch;
		postRelayBytes?: PostRefusalReportBytesFn;
		sealReport?: SealRefusalReportFn;
	},
): Promise<boolean> => {
	const sealed = await sealReport({
		epk: target.epk,
		nonce: base64UrlEncode(target.nonce),
		rpId,
		reason,
	});
	// Fail closed: never send a plaintext fallback if sealing failed or is unavailable.
	if (!sealed || sealed.length === 0) return false;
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

/**
 * Ends a request Ring will not sign as a failure rather than a cancellation.
 * Cancels the WebAuthn ceremony FIRST so a slow relay can never stall the OS sheet,
 * then dispatches an encrypted refusal report fire-and-forget with a short timeout.
 */
export const refusePasskeyRequest = async ({
	requestId,
	envelope,
	rpId,
	reason,
	fetchImpl,
	postRelayBytes,
	sealReport,
}: {
	requestId: string;
	/** base64url E from the launch options. */
	envelope: string;
	rpId: string;
	reason: PasskeyRefusalReason;
	fetchImpl?: typeof fetch;
	postRelayBytes?: PostRefusalReportBytesFn;
	sealReport?: SealRefusalReportFn;
}): Promise<boolean> => {
	const target = reportTargetFor(envelope);
	const cancelled = await cancelPasskeyRequest(requestId, reason, { refused: true });
	if (target) {
		postRefusalReport(target, { rpId, reason, fetchImpl, postRelayBytes, sealReport }).catch(() => false);
	}
	return cancelled;
};
