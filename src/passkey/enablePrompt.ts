import { AppState } from 'react-native';
import { createMMKV } from 'react-native-mmkv';
import {
	getPasskeyProviderStatus,
	isPasskeyPrfPlatformSupported,
	type PasskeyProviderStatus,
} from './native';
import { parsePasskeyReadyHintTarget } from './readyHint';

export const PASSKEY_ENABLE_PROMPT_STORAGE_ID = 'pubky-passkey';
export const PASSKEY_ENABLE_PROMPT_SEEN_KEY = 'passkey.enablePromptSeen';
export const SETTINGS_RETURN_FALLBACK_MS = 1000;

export interface PasskeyPromptStorage {
	getBoolean: (key: string) => boolean | undefined;
	set: (key: string, value: boolean) => void;
}

let defaultStorage: PasskeyPromptStorage | undefined;

const getDefaultStorage = (): PasskeyPromptStorage => {
	defaultStorage ??= createMMKV({ id: PASSKEY_ENABLE_PROMPT_STORAGE_ID });
	return defaultStorage;
};

/**
 * Returns true only when `authUrl` carries a valid, strictly parsed `pkh=1`
 * passkey-support signal on a sign-in route with an allowed HTTPS relay and
 * 32-byte secret (matching `readyHint.ts`).
 */
export const hasPasskeySupportSignal = (authUrl: string): boolean =>
	parsePasskeyReadyHintTarget(authUrl) !== null;

export const hasSeenPasskeyEnablePrompt = (storage?: PasskeyPromptStorage): boolean => {
	try {
		return Boolean((storage ?? getDefaultStorage()).getBoolean(PASSKEY_ENABLE_PROMPT_SEEN_KEY));
	} catch {
		return false;
	}
};

export const markPasskeyEnablePromptSeen = (storage?: PasskeyPromptStorage): void => {
	try {
		(storage ?? getDefaultStorage()).set(PASSKEY_ENABLE_PROMPT_SEEN_KEY, true);
	} catch (error) {
		console.warn('Failed to persist passkey enable prompt flag', error);
	}
};

/**
 * Determines whether the one-time "Enable Passkey Sign-in" prompt should be shown
 * before continuing a pending `pubkyauth://` deeplink auth request.
 *
 * Fails closed unless all conditions hold:
 * - same-device deeplink (`isDeeplink === true`)
 * - valid passkey-support signal (`pkh=1` on a valid sign-in URL)
 * - supported OS version (iOS 18+ with PRF, or Android 14 / API 34+)
 * - not previously shown on this install
 * - provider is supported and currently disabled (`enabled === false`)
 */
export const shouldShowEnablePasskeyPrompt = async ({
	authUrl,
	isDeeplink,
	storage,
	isPlatformSupported = isPasskeyPrfPlatformSupported,
	getProviderStatus = getPasskeyProviderStatus,
}: {
	authUrl: string;
	isDeeplink?: boolean;
	storage?: PasskeyPromptStorage;
	isPlatformSupported?: () => boolean;
	getProviderStatus?: () => Promise<PasskeyProviderStatus>;
}): Promise<boolean> => {
	if (!isDeeplink) return false;
	if (!hasPasskeySupportSignal(authUrl)) return false;
	if (!isPlatformSupported()) return false;
	if (hasSeenPasskeyEnablePrompt(storage)) return false;

	let status: PasskeyProviderStatus;
	try {
		status = await getProviderStatus();
	} catch {
		return false;
	}
	if (!status.supported || !status.prfSupported || status.enabled !== false) {
		return false;
	}

	return !hasSeenPasskeyEnablePrompt(storage);
};

/**
 * Waits for Ring to return to the foreground after opening OS credential-provider
 * settings so the subsequent ConfirmAuth countdown does not tick down while the
 * user is in Settings. Falls back after `fallbackMs` if the OS never backgrounds
 * Ring (for example an inline overlay or failed launch).
 */
export const waitForReturnFromSettings = ({
	signal,
	fallbackMs = SETTINGS_RETURN_FALLBACK_MS,
}: {
	signal?: AbortSignal;
	fallbackMs?: number;
} = {}): Promise<void> =>
	new Promise(resolve => {
		if (signal?.aborted) {
			resolve();
			return;
		}
		let settled = false;
		let sawBackground = AppState.currentState === 'background' || AppState.currentState === 'inactive';
		let fallbackTimer: ReturnType<typeof setTimeout> | undefined;

		const finish = (): void => {
			if (settled) return;
			settled = true;
			if (fallbackTimer !== undefined) {
				clearTimeout(fallbackTimer);
				fallbackTimer = undefined;
			}
			subscription.remove();
			signal?.removeEventListener('abort', finish);
			resolve();
		};

		const subscription = AppState.addEventListener('change', nextState => {
			if (nextState === 'background' || nextState === 'inactive') {
				sawBackground = true;
				if (fallbackTimer !== undefined) {
					clearTimeout(fallbackTimer);
					fallbackTimer = undefined;
				}
				return;
			}
			if (sawBackground && nextState === 'active') {
				finish();
			}
		});

		signal?.addEventListener('abort', finish, { once: true });

		if (!sawBackground) {
			fallbackTimer = setTimeout(finish, fallbackMs);
		}
	});
