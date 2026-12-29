import type { Dispatch } from 'redux';
import { Result, err, ok } from '@synonymdev/result';
import { parseDeepLink } from '@synonymdev/react-native-pubky';
import type { PubkyAuthDetails, PubkyDeepLinkDetails } from '@synonymdev/react-native-pubky';
import { createMMKV } from 'react-native-mmkv';
import { expectedSignerOfUrl, isExpectedSigner } from '../utils/expectedSigner';
import { DeviceAuthError } from '../utils/deviceAuth';
import { performAuth } from '../utils/pubky';
import { needsManagementWarning } from '../utils/managementWarning';
import { getAuthorizedGrantCountFromStore, getStore } from '../utils/store-helpers';
import { syncAuthorizedGrantsAfterAuth } from '../utils/authorizedGrants';
import { getAuthorizablePubkys } from '../store/selectors/pubkySelectors';
import type { ConfirmAuthPayload } from '../sheets/types';
import { base64UrlDecode, hasEnvelopeBase64Prefix, PubkyEnvelope } from './envelope';
import {
	canonicaliseRelay,
	isAllowedRelayUrl,
	isClientIdAllowed,
	isEnvelopeExpired,
	PasskeyRejectReason,
	PubkyAuthLinkFields,
	validatePasskeyRequest,
} from './policy';
import { createNonceCache, NonceCache } from './nonceCache';
import { toZ32 } from './snapshot';
import { completePasskeyRequest } from './native';

/** Initial props the Android provider passes to the PubkyPasskeyConsent surface. */
export interface PasskeyRequestProps {
	requestId: string;
	/** rpId from the browser's request; Chrome has already checked it against the origin. */
	rpId: string;
	/** Host of CallingAppInfo.getOrigin() for an allowlisted browser. */
	originHost?: string;
	/** base64url E, taken from the WebAuthn challenge. */
	envelope: string;
	/** z-base-32 pubky of the entry the user picked in the OS sheet. */
	pubky: string;
	/** Set when the activity has already refused the caller; the surface only reports it. */
	refusal?: 'browser_not_allowed' | 'origin_mismatch';
}

export type PasskeyRequestError =
	| PasskeyRejectReason
	| 'unknown_pubky'
	| 'expected_signer_mismatch'
	| 'invalid_link'
	| 'browser_not_allowed';

export class PasskeyRequestRejection extends Error {
	readonly code: PasskeyRequestError;

	constructor(code: PasskeyRequestError, message: string = code) {
		super(message);
		this.code = code;
	}
}

export interface PreparedPasskeyRequest {
	requestId: string;
	rpId: string;
	pubky: string;
	storeKey: string;
	envelope: PubkyEnvelope;
	payload: ConfirmAuthPayload;
}

let nonceCache: NonceCache | undefined;
const getNonceCache = (): NonceCache => {
	nonceCache ??= createNonceCache(createMMKV({ id: 'pubky-passkey' }));
	return nonceCache;
};

const matchesValidatedLink = (
	details: PubkyDeepLinkDetails,
	link: PubkyAuthLinkFields,
	rpId: string,
): details is PubkyDeepLinkDetails & PubkyAuthDetails => {
	if (details.kind !== 'signin_grant') return false;
	if (details.approval_format !== 'signed_approval_v1') return false;
	if (details.secret !== undefined) return false;
	if (!details.client_id || details.client_id !== link.clientId) return false;
	if (!isClientIdAllowed({ clientId: details.client_id, rpId })) return false;
	if (!details.client_public_key || details.client_public_key !== link.clientPublicKey) return false;
	if (!details.ephemeral_public_key || details.ephemeral_public_key !== link.ephemeralPublicKey) return false;
	if (!details.relay || !isAllowedRelayUrl(details.relay)) return false;
	const canonicalDetailsRelay = canonicaliseRelay(details.relay);
	const canonicalLinkRelay = link.relay ? canonicaliseRelay(link.relay) : null;
	if (!canonicalDetailsRelay || !canonicalLinkRelay || canonicalDetailsRelay !== canonicalLinkRelay) {
		return false;
	}
	return true;
};

export const preparePasskeyRequest = async (
	props: PasskeyRequestProps,
	{ nowSeconds = Math.floor(Date.now() / 1000), cache }: { nowSeconds?: number; cache?: NonceCache } = {},
): Promise<Result<PreparedPasskeyRequest>> => {
	const fail = (code: PasskeyRequestError): Result<PreparedPasskeyRequest> => err(new PasskeyRequestRejection(code));
	if (props.refusal) return fail(props.refusal);

	if (!hasEnvelopeBase64Prefix(props.envelope)) {
		return fail('malformed');
	}
	let envelopeBytes: Uint8Array;
	try {
		envelopeBytes = base64UrlDecode(props.envelope);
	} catch {
		return fail('malformed');
	}
	const resolvedCache = cache ?? getNonceCache();
	const validation = validatePasskeyRequest({
		envelopeBytes,
		rpId: props.rpId,
		originHost: props.originHost,
		nowSeconds,
		hasSeenNonce: resolvedCache.has,
	});
	if (!validation.ok) return fail(validation.reason);

	const authorizable = getAuthorizablePubkys(getStore());
	const storeKey = Object.keys(authorizable).find(key => toZ32(key) === props.pubky);
	if (!storeKey) return fail('unknown_pubky');

	// Enforce spk and invoke Rust parseDeepLink directly on the exact validated
	// envelope URL (never through parseInput's multi-pass decoding).
	const expected = expectedSignerOfUrl(validation.envelope.url);
	if (!expected.ok || expected.expectedSigner !== validation.link.expectedSigner) {
		return fail('malformed');
	}
	if (expected.expectedSigner) {
		const holdsExpected = Object.keys(authorizable).some(key => toZ32(key) === expected.expectedSigner);
		if (!holdsExpected) {
			return fail('unknown_pubky');
		}
		if (!isExpectedSigner(storeKey, expected.expectedSigner)) {
			return fail('expected_signer_mismatch');
		}
	}

	const parsed = await parseDeepLink(validation.envelope.url);
	if (parsed.isErr()) {
		return err(new PasskeyRequestRejection('invalid_link', parsed.error.message));
	}
	if (!matchesValidatedLink(parsed.value, validation.link, props.rpId)) {
		return fail('invalid_link');
	}

	const payload: ConfirmAuthPayload = {
		pubky: storeKey,
		authUrl: validation.envelope.url,
		authDetails: {
			...parsed.value,
			capabilities: parsed.value.capabilities ?? [],
		},
	};
	if (await needsManagementWarning(storeKey, payload.authUrl, payload.authDetails)) payload.managementWarning = true;

	return ok({
		requestId: props.requestId,
		rpId: props.rpId,
		pubky: props.pubky,
		storeKey,
		envelope: validation.envelope,
		payload,
	});
};

/**
 * Signs the grant, posts it to the relay (performAuth, as for a QR scan) and
 * then hands the WebAuthn assertion back to the OS.
 */
export const approvePasskeyRequest = async ({
	request,
	dispatch,
	approvedCapabilities,
	signal,
	cache,
	nowSeconds,
}: {
	request: PreparedPasskeyRequest;
	dispatch: Dispatch;
	approvedCapabilities?: string;
	signal?: AbortSignal;
	cache?: NonceCache;
	nowSeconds?: number | (() => number);
}): Promise<Result<string>> => {
	const currentNowSeconds = (): number =>
		typeof nowSeconds === 'function' ? nowSeconds() : (nowSeconds ?? Math.floor(Date.now() / 1000));
	if (isEnvelopeExpired(request.envelope.exp, currentNowSeconds())) {
		return err(new PasskeyRequestRejection('expired'));
	}
	const resolvedCache = cache ?? getNonceCache();
	if (!resolvedCache.tryConsume(request.envelope.nonce, request.envelope.exp)) {
		return err(new PasskeyRequestRejection('replayed'));
	}
	const currentCount = getAuthorizedGrantCountFromStore(request.storeKey);
	let deviceAuthCompleted = false;
	let userVerified = false;
	const res = await performAuth({
		pubky: request.storeKey,
		authUrl: request.envelope.url,
		dispatch,
		approvedCapabilities,
		signal,
		onDeviceAuthResult: verified => {
			deviceAuthCompleted = true;
			userVerified = verified === true;
		},
		beforeSign: () =>
			isEnvelopeExpired(request.envelope.exp, currentNowSeconds())
				? err(new PasskeyRequestRejection('expired'))
				: ok(undefined),
	});
	if (res.isErr()) {
		if (res.error instanceof DeviceAuthError && res.error.code === 'cancelled') {
			// Release only if device auth was cancelled strictly before signing could begin.
			if (!deviceAuthCompleted) {
				resolvedCache.release(request.envelope.nonce);
				return res;
			}
			// Nonce stays spent after device auth; return a non-retryable failure instead of cancelled.
			return err('approval_failed');
		}
		return res;
	}
	syncAuthorizedGrantsAfterAuth({
		pubky: request.storeKey,
		dispatch,
		currentCount,
		isGrantAuth: true,
	}).then();
	let completed = false;
	try {
		completed = await completePasskeyRequest({
			requestId: request.requestId,
			pubky: request.pubky,
			userVerified,
		});
	} catch {
		completed = false;
	}
	return completed ? ok('success') : err('complete_failed');
};
