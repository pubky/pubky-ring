import { NativeModules, Platform } from 'react-native';
import {
	ANDROID_PASSKEY_PROVIDER_MIN_API,
	IOS_PASSKEY_IN_APP_ENABLE_MIN_VERSION,
	IOS_PASSKEY_PRF_MIN_VERSION,
	IOS_PASSKEY_PROVIDER_MIN_VERSION,
} from './config';

export interface PasskeyProviderStatus {
	/** The OS can load Ring as a passkey provider. */
	supported: boolean;
	/** Whether the user has turned Ring on as a passkey provider. Null when the OS cannot say. */
	enabled: boolean | null;
	/** iOS only: whether the OS passes PRF inputs to providers (needed for the mailbox route). */
	prfSupported: boolean;
}

export interface PasskeyProviderEnableResult {
	/** Enabled state returned directly by an in-app OS prompt (iOS 18+), or null when Settings was opened instead. */
	enabled: boolean | null;
	/** Whether the OS settings screen was opened as a fallback (iOS 17, older iOS, Android). */
	openedSettings: boolean;
}

interface PubkyPasskeyNativeModule {
	writeSnapshot: (json: string) => Promise<boolean>;
	getProviderStatus: () => Promise<PasskeyProviderStatus>;
	openProviderSettings: () => Promise<boolean>;
	requestEnableProvider?: () => Promise<PasskeyProviderEnableResult>;
	completeRequest: (requestId: string, pubky: string, userVerified: boolean) => Promise<boolean>;
	cancelRequest: (requestId: string, message: string, refused: boolean) => Promise<boolean>;
	sealRefusalReport?: (
		epkBase64Url: string,
		nonceBase64Url: string,
		rpId: string,
		reason: string,
	) => Promise<string | null>;
	sealPasskeyReadyHint?: (secretBase64Url: string, passkeyReady: boolean) => Promise<string | null>;
	postRelayBytes?: (url: string, bodyBase64: string, timeoutMs: number) => Promise<boolean>;
	pruneIdentity?: (pubky: string) => Promise<boolean>;
	clearPasskeyState?: () => Promise<boolean>;
}

const getNativeModule = (): PubkyPasskeyNativeModule | undefined =>
	NativeModules.PubkyPasskey as PubkyPasskeyNativeModule | undefined;

const osMajorVersion = (): number => {
	const version = Platform.Version;
	return typeof version === 'number' ? version : parseInt(String(version), 10) || 0;
};

/** Only the passkey feature is gated; the rest of Ring keeps its own deployment targets (decision 1). */
export const isPasskeyProviderPlatformSupported = (): boolean => {
	if (!getNativeModule()) return false;
	if (Platform.OS === 'ios') return osMajorVersion() >= IOS_PASSKEY_PROVIDER_MIN_VERSION;
	if (Platform.OS === 'android') return osMajorVersion() >= ANDROID_PASSKEY_PROVIDER_MIN_API;
	return false;
};

export const isPasskeyPrfPlatformSupported = (): boolean =>
	isPasskeyProviderPlatformSupported() &&
	(Platform.OS === 'ios' ? osMajorVersion() >= IOS_PASSKEY_PRF_MIN_VERSION : true);

export const isPasskeyInAppEnableSupported = (): boolean =>
	Platform.OS === 'ios' &&
	osMajorVersion() >= IOS_PASSKEY_IN_APP_ENABLE_MIN_VERSION &&
	typeof getNativeModule()?.requestEnableProvider === 'function';

export const writePasskeySnapshot = async (json: string): Promise<boolean> => {
	const nativeModule = getNativeModule();
	if (!nativeModule || !isPasskeyProviderPlatformSupported()) return false;
	try {
		return await nativeModule.writeSnapshot(json);
	} catch (e) {
		console.warn('Failed to write passkey snapshot', e);
		return false;
	}
};

export const getPasskeyProviderStatus = async (): Promise<PasskeyProviderStatus> => {
	const nativeModule = getNativeModule();
	if (!nativeModule || !isPasskeyProviderPlatformSupported()) {
		return { supported: false, enabled: null, prfSupported: false };
	}
	try {
		return await nativeModule.getProviderStatus();
	} catch {
		return { supported: false, enabled: null, prfSupported: false };
	}
};

export const openPasskeyProviderSettings = async (): Promise<boolean> => {
	const nativeModule = getNativeModule();
	if (!nativeModule) return false;
	try {
		return await nativeModule.openProviderSettings();
	} catch (e) {
		console.warn('Failed to open passkey provider settings', e);
		return false;
	}
};

/**
 * Prompts to enable Ring as a passkey provider in place on iOS 18+, falling back to
 * credential provider settings whenever the provider does not become enabled (or if the
 * in-app call fails or is unavailable), and keeping Android's existing settings flow.
 */
export const requestEnablePasskeyProvider = async (): Promise<PasskeyProviderEnableResult> => {
	const nativeModule = getNativeModule();
	if (!nativeModule) return { enabled: null, openedSettings: false };
	if (typeof nativeModule.requestEnableProvider === 'function') {
		try {
			const res = await nativeModule.requestEnableProvider();
			const enabled = typeof res?.enabled === 'boolean' ? res.enabled : null;
			const openedSettings = Boolean(res?.openedSettings);
			if (enabled === true || openedSettings) {
				return { enabled, openedSettings };
			}
			const status = await getPasskeyProviderStatus();
			if (status.enabled === true) {
				return { enabled: true, openedSettings: false };
			}
			console.warn('Passkey in-app enable did not enable provider; falling back to settings');
		} catch (e) {
			console.warn('Passkey in-app enable failed; falling back to settings', e);
		}
	}
	try {
		const opened = await nativeModule.openProviderSettings();
		return { enabled: null, openedSettings: Boolean(opened) };
	} catch (e) {
		console.warn('Failed to open passkey provider settings', e);
		return { enabled: null, openedSettings: false };
	}
};

/**
 * Shared enable action used by both Settings and the one-time passkey prompt sheet.
 * Opens credential-provider settings directly when already enabled; otherwise prompts
 * in place on iOS 18+ (falling back to settings) and deep-links to settings on Android 14+.
 */
export const enablePasskeyProvider = async ({
	alreadyEnabled = false,
}: {
	alreadyEnabled?: boolean;
} = {}): Promise<PasskeyProviderEnableResult> => {
	if (alreadyEnabled) {
		const opened = await openPasskeyProviderSettings();
		return { enabled: true, openedSettings: opened };
	}
	return requestEnablePasskeyProvider();
};

export const completePasskeyRequest = async ({
	requestId,
	pubky,
	userVerified,
}: {
	requestId: string;
	pubky: string;
	userVerified: boolean;
}): Promise<boolean> => {
	const nativeModule = getNativeModule();
	if (!nativeModule) return false;
	try {
		return await nativeModule.completeRequest(requestId, pubky, userVerified);
	} catch {
		return false;
	}
};

/** A refusal ends the request as a failure (NotReadableError in Chrome), otherwise as a cancellation (NotAllowedError). */
export const cancelPasskeyRequest = async (
	requestId: string,
	message: string,
	{ refused = false }: { refused?: boolean } = {},
): Promise<boolean> => {
	const nativeModule = getNativeModule();
	if (!nativeModule) return false;
	try {
		return await nativeModule.cancelRequest(requestId, message, refused);
	} catch {
		return false;
	}
};

/**
 * Seals an encrypted v2 refusal report natively on Android using platform RFC 9180 HPKE
 * (Android Conscrypt). Returns raw sealed bytes (`0x02 || enc || ct || tag`), or null on
 * failure or on iOS (fail closed).
 *
 * On iOS, passkey consent and refusal reporting run natively inside the Credential Provider
 * extension (`ios/PubkyRingCredentialProvider/PasskeyReport.swift` using `CryptoKit.HPKE`);
 * the JS consent surface is Android-only by design.
 */
export const sealPasskeyReport = async ({
	epk,
	nonce,
	rpId,
	reason,
}: {
	epk: string;
	nonce: string;
	rpId: string;
	reason: string;
}): Promise<Uint8Array | null> => {
	if (Platform.OS !== 'android') return null;
	const nativeModule = getNativeModule();
	if (!nativeModule?.sealRefusalReport || !isPasskeyProviderPlatformSupported()) return null;
	try {
		const base64 = await nativeModule.sealRefusalReport(epk, nonce, rpId, reason);
		if (typeof base64 !== 'string' || base64.length === 0) return null;
		const { Buffer } = require('buffer');
		const bytes = new Uint8Array(Buffer.from(base64, 'base64'));
		return bytes.length > 0 ? bytes : null;
	} catch {
		return null;
	}
};

const PASSKEY_READY_HINT_BODY_LENGTH = 31;

/**
 * Seals a fixed-size encrypted v1 `passkeyReady` hint natively using platform
 * HKDF-SHA256 + AES-256-GCM (iOS CryptoKit / Android Conscrypt).
 * Returns raw sealed bytes (`0x01 || nonce(12) || ct(2) || tag(16)`), or null on failure (fail closed).
 */
export const sealPasskeyReadyHint = async ({
	secret,
	passkeyReady,
}: {
	secret: string;
	passkeyReady: boolean;
}): Promise<Uint8Array | null> => {
	const nativeModule = getNativeModule();
	if (!nativeModule?.sealPasskeyReadyHint || !isPasskeyPrfPlatformSupported()) return null;
	try {
		const base64 = await nativeModule.sealPasskeyReadyHint(secret, passkeyReady);
		if (typeof base64 !== 'string' || base64.length === 0) return null;
		const { Buffer } = require('buffer');
		const bytes = new Uint8Array(Buffer.from(base64, 'base64'));
		return bytes.length === PASSKEY_READY_HINT_BODY_LENGTH ? bytes : null;
	} catch {
		return null;
	}
};

/**
 * Posts opaque binary bytes to a validated HTTPS relay URL via the native no-redirect
 * transport (NSURLSession with willPerformHTTPRedirection -> nil on iOS; HttpsURLConnection
 * with instanceFollowRedirects = false on Android). React Native's XMLHttpRequest-backed
 * fetch ignores `redirect: 'error'` and follows redirects natively, so relay POSTs must
 * go through this bridge rather than global fetch.
 */
export const postPasskeyRelayBytes = async ({
	url,
	body,
	timeoutMs,
}: {
	url: string;
	body: Uint8Array;
	timeoutMs: number;
}): Promise<boolean> => {
	const nativeModule = getNativeModule();
	if (!nativeModule?.postRelayBytes || !isPasskeyProviderPlatformSupported()) return false;
	if (!body || body.length === 0) return false;
	try {
		const { Buffer } = require('buffer');
		return Boolean(await nativeModule.postRelayBytes(url, Buffer.from(body).toString('base64'), timeoutMs));
	} catch {
		return false;
	}
};

/**
 * Prunes per-identity native passkey state (iOS `registeredRpIds`, snapshot entry, and
 * `ASCredentialIdentityStore`; Android request-code mapping and snapshot entry) when a
 * pubky is deleted or removed.
 */
export const prunePasskeyIdentity = async (pubky: string): Promise<boolean> => {
	const nativeModule = getNativeModule();
	if (!nativeModule?.pruneIdentity) return false;
	try {
		return await nativeModule.pruneIdentity(pubky);
	} catch {
		return false;
	}
};

/**
 * Clears all per-identity native passkey state on wipe while leaving the replay-protection
 * nonce cache intact.
 */
export const clearPasskeyState = async (): Promise<boolean> => {
	const nativeModule = getNativeModule();
	if (!nativeModule?.clearPasskeyState) return false;
	try {
		return await nativeModule.clearPasskeyState();
	} catch {
		return false;
	}
};
