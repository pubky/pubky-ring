import { AppState, NativeModules, Platform } from 'react-native';
import vectors from './fixtures/passkey/vectors.json';
import {
	PASSKEY_ENABLE_PROMPT_SEEN_KEY,
	PASSKEY_ENABLE_PROMPT_STORAGE_ID,
	SETTINGS_RETURN_FALLBACK_MS,
	hasPasskeySupportSignal,
	hasSeenPasskeyEnablePrompt,
	markPasskeyEnablePromptSeen,
	shouldShowEnablePasskeyPrompt,
	waitForReturnFromSettings,
	type PasskeyPromptStorage,
} from '../src/passkey/enablePrompt';
import { enablePasskeyProvider, type PasskeyProviderStatus } from '../src/passkey/native';
import { PASSKEY_READY_HINT_FLAG_PARAM, PASSKEY_READY_HINT_FLAG_VALUE } from '../src/passkey/readyHint';

const mockMmkvStore = new Map<string, boolean>();
jest.mock('react-native-mmkv', () => ({
	createMMKV: jest.fn(() => ({
		getBoolean: (key: string) => mockMmkvStore.get(key),
		set: (key: string, value: boolean) => {
			mockMmkvStore.set(key, value);
		},
	})),
}));

const makeAuthUrl = ({
	route = 'signin_grant',
	relay = vectors.readyHint.relay,
	secret = vectors.readyHint.secretBase64Url,
	extra = `${PASSKEY_READY_HINT_FLAG_PARAM}=${PASSKEY_READY_HINT_FLAG_VALUE}`,
}: {
	route?: string;
	relay?: string | null;
	secret?: string | null;
	extra?: string | null;
} = {}): string => {
	const parts = ['caps=%2Fpub%2Fpubky.app%2F%3Arw'];
	if (relay !== null) parts.push(`relay=${encodeURIComponent(relay)}`);
	if (secret !== null) parts.push(`secret=${encodeURIComponent(secret)}`);
	if (extra !== null) parts.push(extra);
	return `pubkyauth://${route}?${parts.join('&')}`;
};

const createMemoryStorage = (): PasskeyPromptStorage & { data: Map<string, boolean> } => {
	const data = new Map<string, boolean>();
	return {
		data,
		getBoolean: key => data.get(key),
		set: (key, value) => {
			data.set(key, value);
		},
	};
};

const statusOf = (overrides: Partial<PasskeyProviderStatus> = {}): (() => Promise<PasskeyProviderStatus>) =>
	jest.fn(async () => ({
		supported: true,
		enabled: false,
		prfSupported: true,
		...overrides,
	}));

describe('passkey enable prompt gating', () => {
	const originalOs = Platform.OS;
	const originalVersion = Platform.Version;

	const setPlatform = (os: 'ios' | 'android', version: string | number) => {
		Object.defineProperty(Platform, 'OS', { configurable: true, value: os });
		Object.defineProperty(Platform, 'Version', { configurable: true, value: version });
	};

	beforeEach(() => {
		mockMmkvStore.clear();
		setPlatform('ios', '18.2');
		NativeModules.PubkyPasskey = {
			getProviderStatus: jest.fn(async () => ({
				supported: true,
				enabled: false,
				prfSupported: true,
			})),
			requestEnableProvider: jest.fn(async () => ({ enabled: true, openedSettings: false })),
			openProviderSettings: jest.fn(async () => true),
		};
	});

	afterEach(() => {
		delete NativeModules.PubkyPasskey;
		Object.defineProperty(Platform, 'OS', { configurable: true, value: originalOs });
		Object.defineProperty(Platform, 'Version', { configurable: true, value: originalVersion });
		jest.restoreAllMocks();
	});

	describe('hasPasskeySupportSignal', () => {
		it.each(['signin_grant', 'signin', ''])('accepts valid pkh=1 signal on %j route', route => {
			expect(hasPasskeySupportSignal(makeAuthUrl({ route }))).toBe(true);
		});

		it('rejects legacy deeplinks without pkh=1', () => {
			expect(hasPasskeySupportSignal(makeAuthUrl({ extra: null }))).toBe(false);
		});

		it.each([
			['pkh=0', 'pkh=0'],
			['pkh=true', 'pkh=true'],
			['duplicate pkh', 'pkh=1&pkh=1'],
			['fragment suffix', 'pkh=1#frag'],
		])('rejects malformed or non-matching %s', (_label, extra) => {
			expect(hasPasskeySupportSignal(makeAuthUrl({ extra }))).toBe(false);
		});

		it('rejects signup routes, insecure relays, and invalid secrets', () => {
			expect(hasPasskeySupportSignal(makeAuthUrl({ route: 'signup' }))).toBe(false);
			expect(hasPasskeySupportSignal(makeAuthUrl({ route: 'signup_grant' }))).toBe(false);
			expect(hasPasskeySupportSignal(makeAuthUrl({ relay: 'http://relay.example/inbox' }))).toBe(false);
			expect(hasPasskeySupportSignal(makeAuthUrl({ secret: 'too-short' }))).toBe(false);
		});
	});

	describe('shouldShowEnablePasskeyPrompt', () => {
		it('returns true on first passkey-signalled deeplink on iOS 18+ when disabled', async () => {
			setPlatform('ios', '18.0');
			const storage = createMemoryStorage();
			const getProviderStatus = statusOf({ supported: true, enabled: false, prfSupported: true });

			await expect(
				shouldShowEnablePasskeyPrompt({
					authUrl: makeAuthUrl(),
					isDeeplink: true,
					storage,
					getProviderStatus,
				}),
			).resolves.toBe(true);
			expect(getProviderStatus).toHaveBeenCalledTimes(1);
		});

		it('returns true on first passkey-signalled deeplink on Android 14+ when disabled', async () => {
			setPlatform('android', 34);
			const storage = createMemoryStorage();
			const getProviderStatus = statusOf({ supported: true, enabled: false, prfSupported: true });

			await expect(
				shouldShowEnablePasskeyPrompt({
					authUrl: makeAuthUrl(),
					isDeeplink: true,
					storage,
					getProviderStatus,
				}),
			).resolves.toBe(true);
			expect(getProviderStatus).toHaveBeenCalledTimes(1);
		});

		it.each<[string, 'ios' | 'android', string | number]>([
			['iOS 17.5', 'ios', '17.5'],
			['iOS 16.6', 'ios', '16.6'],
			['Android 13 (API 33)', 'android', 33],
			['Android 12 (API 31)', 'android', 31],
		])('returns false on unsupported OS (%s) without querying native status', async (_label, os, version) => {
			setPlatform(os, version);
			const storage = createMemoryStorage();
			const getProviderStatus = statusOf();

			await expect(
				shouldShowEnablePasskeyPrompt({
					authUrl: makeAuthUrl(),
					isDeeplink: true,
					storage,
					getProviderStatus,
				}),
			).resolves.toBe(false);
			expect(getProviderStatus).not.toHaveBeenCalled();
		});

		it('returns false for legacy deeplinks without the passkey signal', async () => {
			const storage = createMemoryStorage();
			const getProviderStatus = statusOf();

			await expect(
				shouldShowEnablePasskeyPrompt({
					authUrl: makeAuthUrl({ extra: null }),
					isDeeplink: true,
					storage,
					getProviderStatus,
				}),
			).resolves.toBe(false);
			expect(getProviderStatus).not.toHaveBeenCalled();
		});

		it('returns false for non-deeplink sources (e.g. QR scans)', async () => {
			const storage = createMemoryStorage();
			const getProviderStatus = statusOf();

			await expect(
				shouldShowEnablePasskeyPrompt({
					authUrl: makeAuthUrl(),
					isDeeplink: false,
					storage,
					getProviderStatus,
				}),
			).resolves.toBe(false);
			expect(getProviderStatus).not.toHaveBeenCalled();
		});

		it.each<[string, PasskeyProviderStatus]>([
			['provider already enabled', { supported: true, enabled: true, prfSupported: true }],
			['provider enabled unknown (null)', { supported: true, enabled: null, prfSupported: true }],
			['native reports unsupported', { supported: false, enabled: false, prfSupported: true }],
			['native reports prfSupported false', { supported: true, enabled: false, prfSupported: false }],
		])('returns false when %s', async (_label, status) => {
			const storage = createMemoryStorage();

			await expect(
				shouldShowEnablePasskeyPrompt({
					authUrl: makeAuthUrl(),
					isDeeplink: true,
					storage,
					getProviderStatus: async () => status,
				}),
			).resolves.toBe(false);
		});

		it('fails closed when getProviderStatus throws', async () => {
			const storage = createMemoryStorage();

			await expect(
				shouldShowEnablePasskeyPrompt({
					authUrl: makeAuthUrl(),
					isDeeplink: true,
					storage,
					getProviderStatus: async () => {
						throw new Error('bridge error');
					},
				}),
			).resolves.toBe(false);
		});

		it('never returns true again once marked seen', async () => {
			const storage = createMemoryStorage();
			const getProviderStatus = statusOf();

			expect(hasSeenPasskeyEnablePrompt(storage)).toBe(false);
			await expect(
				shouldShowEnablePasskeyPrompt({
					authUrl: makeAuthUrl(),
					isDeeplink: true,
					storage,
					getProviderStatus,
				}),
			).resolves.toBe(true);

			markPasskeyEnablePromptSeen(storage);
			expect(hasSeenPasskeyEnablePrompt(storage)).toBe(true);
			expect(storage.data.get(PASSKEY_ENABLE_PROMPT_SEEN_KEY)).toBe(true);

			await expect(
				shouldShowEnablePasskeyPrompt({
					authUrl: makeAuthUrl(),
					isDeeplink: true,
					storage,
					getProviderStatus,
				}),
			).resolves.toBe(false);
			// Second check short-circuited before querying native status.
			expect(getProviderStatus).toHaveBeenCalledTimes(1);
		});

		it('persists seen flag in the default pubky-passkey MMKV store', () => {
			const { createMMKV } = require('react-native-mmkv');
			expect(hasSeenPasskeyEnablePrompt()).toBe(false);
			markPasskeyEnablePromptSeen();
			expect(createMMKV).toHaveBeenCalledWith({ id: PASSKEY_ENABLE_PROMPT_STORAGE_ID });
			expect(hasSeenPasskeyEnablePrompt()).toBe(true);
			expect(mockMmkvStore.get(PASSKEY_ENABLE_PROMPT_SEEN_KEY)).toBe(true);
		});

		it('re-checks the seen flag after awaiting getProviderStatus to prevent concurrent prompts', async () => {
			const storage = createMemoryStorage();
			const getProviderStatus = jest.fn(async () => {
				markPasskeyEnablePromptSeen(storage);
				return { supported: true, enabled: false, prfSupported: true };
			});

			await expect(
				shouldShowEnablePasskeyPrompt({
					authUrl: makeAuthUrl(),
					isDeeplink: true,
					storage,
					getProviderStatus,
				}),
			).resolves.toBe(false);
		});
	});

	describe('enablePasskeyProvider', () => {
		it('uses the in-app enable prompt on iOS 18+ when not already enabled', async () => {
			setPlatform('ios', '18.3');
			const result = await enablePasskeyProvider();
			expect(result).toEqual({ enabled: true, openedSettings: false });
			expect(NativeModules.PubkyPasskey.requestEnableProvider).toHaveBeenCalledTimes(1);
			expect(NativeModules.PubkyPasskey.openProviderSettings).not.toHaveBeenCalled();
		});

		it('opens OS settings directly when alreadyEnabled is true', async () => {
			setPlatform('ios', '18.3');
			const result = await enablePasskeyProvider({ alreadyEnabled: true });
			expect(result).toEqual({ enabled: true, openedSettings: true });
			expect(NativeModules.PubkyPasskey.openProviderSettings).toHaveBeenCalledTimes(1);
			expect(NativeModules.PubkyPasskey.requestEnableProvider).not.toHaveBeenCalled();
		});

		it('deep-links to Android credential-provider settings on Android 14+', async () => {
			setPlatform('android', 34);
			delete NativeModules.PubkyPasskey.requestEnableProvider;
			const result = await enablePasskeyProvider();
			expect(result).toEqual({ enabled: null, openedSettings: true });
			expect(NativeModules.PubkyPasskey.openProviderSettings).toHaveBeenCalledTimes(1);
		});
	});

	describe('waitForReturnFromSettings', () => {
		let listeners: Array<(state: string) => void>;

		beforeEach(() => {
			jest.useFakeTimers();
			listeners = [];
			Object.defineProperty(AppState, 'currentState', { configurable: true, value: 'active' });
			jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, listener) => {
				listeners.push(listener as (state: string) => void);
				return {
					remove: () => {
						listeners = listeners.filter(fn => fn !== listener);
					},
				} as ReturnType<typeof AppState.addEventListener>;
			});
		});

		afterEach(() => {
			jest.useRealTimers();
		});

		const emitState = (state: string) => {
			for (const listener of [...listeners]) {
				listener(state);
			}
		};

		it('waits until Ring returns to active after backgrounding', async () => {
			let resolved = false;
			const promise = waitForReturnFromSettings().then(() => {
				resolved = true;
			});

			emitState('background');
			jest.advanceTimersByTime(SETTINGS_RETURN_FALLBACK_MS * 10);
			await Promise.resolve();
			expect(resolved).toBe(false);

			emitState('active');
			await promise;
			expect(resolved).toBe(true);
			expect(listeners).toHaveLength(0);
		});

		it('resolves after fallbackMs if Ring never leaves active', async () => {
			let resolved = false;
			const promise = waitForReturnFromSettings({ fallbackMs: 500 }).then(() => {
				resolved = true;
			});

			jest.advanceTimersByTime(499);
			await Promise.resolve();
			expect(resolved).toBe(false);

			jest.advanceTimersByTime(1);
			await promise;
			expect(resolved).toBe(true);
			expect(listeners).toHaveLength(0);
		});

		it('cleans up immediately when aborted', async () => {
			const controller = new AbortController();
			const promise = waitForReturnFromSettings({ signal: controller.signal });

			emitState('background');
			controller.abort();
			await promise;
			expect(listeners).toHaveLength(0);
		});
	});
});
