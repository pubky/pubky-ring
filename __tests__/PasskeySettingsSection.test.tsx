import React from 'react';
import { AppState, NativeModules, Platform } from 'react-native';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import PasskeySettingsSection from '../src/components/PasskeySettingsSection';

jest.mock('react-i18next', () => ({
	useTranslation: () => ({ t: (key: string) => key }),
}));

jest.mock('../src/components/Button.tsx', () => {
	const ReactMock = require('react');
	const { Pressable, Text } = require('react-native');
	return {
		__esModule: true,
		default: ({ text, icon, ...props }: { text: string; icon?: React.ReactNode }) =>
			ReactMock.createElement(Pressable, props, icon, ReactMock.createElement(Text, null, text)),
	};
});

jest.mock('../src/icons/index.ts', () => {
	const ReactMock = require('react');
	const { View } = require('react-native');
	return {
		Lock: () => ReactMock.createElement(View, { testID: 'PasskeySettingsLockIcon' }),
	};
});

jest.mock('../src/theme/typography', () => {
	const { Text } = require('react-native');
	return { TextBaseM: Text, TextSmM: Text, TextXsM: Text };
});

type AppStateListener = (state: string) => void;

describe('PasskeySettingsSection', () => {
	const originalOs = Platform.OS;
	const originalVersion = Platform.Version;
	let appStateListeners: AppStateListener[];
	let addEventListenerSpy: jest.SpyInstance;

	const setPlatform = (os: 'ios' | 'android', version: string | number) => {
		Object.defineProperty(Platform, 'OS', { configurable: true, value: os });
		Object.defineProperty(Platform, 'Version', { configurable: true, value: version });
	};

	const emitAppState = (state: string) => {
		for (const listener of [...appStateListeners]) {
			listener(state);
		}
	};

	type ProviderStatus = {
		supported: boolean;
		enabled: boolean | null;
		prfSupported: boolean;
	};

	const setupSection = ({
		os,
		version,
		statuses,
		requestEnableProvider = jest.fn(async () => ({ enabled: false, openedSettings: false })),
		includeRequestEnable = true,
	}: {
		os: 'ios' | 'android';
		version: string | number;
		statuses: ProviderStatus[];
		requestEnableProvider?: jest.Mock;
		includeRequestEnable?: boolean;
	}) => {
		setPlatform(os, version);
		const getProviderStatus = jest.fn(async () => statuses[statuses.length - 1]);
		statuses.slice(0, -1).forEach(status => getProviderStatus.mockResolvedValueOnce(status));
		const openProviderSettings = jest.fn(async () => true);
		NativeModules.PubkyPasskey = {
			getProviderStatus,
			...(includeRequestEnable ? { requestEnableProvider } : {}),
			openProviderSettings,
		};
		render(<PasskeySettingsSection />);
		return { getProviderStatus, requestEnableProvider, openProviderSettings };
	};

	const pressSettingsButton = async () => {
		await act(async () => {
			fireEvent.press(screen.getByTestId('PasskeyProviderSettingsButton'));
		});
	};

	beforeEach(() => {
		appStateListeners = [];
		addEventListenerSpy = jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, listener) => {
			appStateListeners.push(listener as AppStateListener);
			return {
				remove: () => {
					appStateListeners = appStateListeners.filter(fn => fn !== listener);
				},
			} as ReturnType<typeof AppState.addEventListener>;
		});
	});

	afterEach(() => {
		addEventListenerSpy.mockRestore();
		delete NativeModules.PubkyPasskey;
		Object.defineProperty(Platform, 'OS', { configurable: true, value: originalOs });
		Object.defineProperty(Platform, 'Version', { configurable: true, value: originalVersion });
		jest.restoreAllMocks();
	});

	it('uses the in-app enable prompt on iOS 18+ when disabled and refreshes the enabled state', async () => {
		const { getProviderStatus, requestEnableProvider, openProviderSettings } = setupSection({
			os: 'ios',
			version: '18.2',
			statuses: [
				{ supported: true, enabled: false, prfSupported: true },
				{ supported: true, enabled: true, prfSupported: true },
			],
			requestEnableProvider: jest.fn(async () => ({ enabled: true, openedSettings: false })),
		});

		await waitFor(() => {
			expect(screen.getByText('passkey.settings.enable')).toBeTruthy();
		});
		expect(screen.queryByText('passkey.settings.disabled')).toBeNull();
		expect(screen.queryByText('passkey.settings.enabled')).toBeNull();
		expect(screen.getByTestId('PasskeySettingsLockIcon')).toBeTruthy();

		await pressSettingsButton();

		expect(requestEnableProvider).toHaveBeenCalledTimes(1);
		expect(openProviderSettings).not.toHaveBeenCalled();
		expect(getProviderStatus).toHaveBeenCalledTimes(2);
		expect(screen.getByText('passkey.settings.enabled')).toBeTruthy();
		expect(screen.getByText('passkey.settings.open')).toBeTruthy();
	});

	it.each<{
		scenario: string;
		version: string;
		requestEnableImpl: () => Promise<{ enabled: boolean; openedSettings: boolean }>;
		expectedOpenCalls: number;
		expectWarn: boolean;
	}>([
		{
			scenario: 'does not double-open Settings when native already fell back to Settings',
			version: '26.5',
			requestEnableImpl: async () => ({ enabled: false, openedSettings: true }),
			expectedOpenCalls: 0,
			expectWarn: false,
		},
		{
			scenario: 'falls back to opening Settings when in-app request returns false without opening Settings',
			version: '26.5',
			requestEnableImpl: async () => ({ enabled: false, openedSettings: false }),
			expectedOpenCalls: 1,
			expectWarn: true,
		},
		{
			scenario: 'falls back to opening Settings when in-app request rejects',
			version: '18.0',
			requestEnableImpl: async () => {
				throw new Error('prompt failed');
			},
			expectedOpenCalls: 1,
			expectWarn: true,
		},
	])(
		'on iOS 18+ when disabled, $scenario',
		async ({ version, requestEnableImpl, expectedOpenCalls, expectWarn }) => {
			const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
			const { requestEnableProvider, openProviderSettings } = setupSection({
				os: 'ios',
				version,
				statuses: [{ supported: true, enabled: false, prfSupported: true }],
				requestEnableProvider: jest.fn(requestEnableImpl),
			});

			await waitFor(() => {
				expect(screen.getByText('passkey.settings.enable')).toBeTruthy();
			});

			await pressSettingsButton();

			expect(requestEnableProvider).toHaveBeenCalledTimes(1);
			expect(openProviderSettings).toHaveBeenCalledTimes(expectedOpenCalls);
			if (expectWarn) {
				expect(warnSpy).toHaveBeenCalled();
			} else {
				expect(warnSpy).not.toHaveBeenCalled();
			}
			expect(screen.queryByText('passkey.settings.enabled')).toBeNull();
			expect(screen.getByText('passkey.settings.enable')).toBeTruthy();
		},
	);

	it('opens iOS Settings on iOS 18+ when Ring is already enabled', async () => {
		const { requestEnableProvider, openProviderSettings } = setupSection({
			os: 'ios',
			version: '18.4',
			statuses: [{ supported: true, enabled: true, prfSupported: true }],
			requestEnableProvider: jest.fn(async () => ({ enabled: true, openedSettings: false })),
		});

		await waitFor(() => {
			expect(screen.getByText('passkey.settings.enabled')).toBeTruthy();
		});
		expect(screen.getByText('passkey.settings.open')).toBeTruthy();

		await pressSettingsButton();

		expect(openProviderSettings).toHaveBeenCalledTimes(1);
		expect(requestEnableProvider).not.toHaveBeenCalled();
	});

	it('refreshes enabled status when the app becomes active', async () => {
		const { getProviderStatus } = setupSection({
			os: 'ios',
			version: '18.1',
			statuses: [
				{ supported: true, enabled: false, prfSupported: true },
				{ supported: true, enabled: true, prfSupported: true },
			],
		});

		await waitFor(() => {
			expect(screen.getByText('passkey.settings.enable')).toBeTruthy();
		});
		expect(screen.queryByText('passkey.settings.enabled')).toBeNull();

		await act(async () => {
			emitAppState('background');
		});
		expect(getProviderStatus).toHaveBeenCalledTimes(1);

		await act(async () => {
			emitAppState('active');
		});
		await waitFor(() => {
			expect(screen.getByText('passkey.settings.enabled')).toBeTruthy();
		});
		expect(getProviderStatus).toHaveBeenCalledTimes(2);
	});

	it('shows the enable label and PRF hint on iOS 17 when disabled', async () => {
		const { requestEnableProvider, openProviderSettings } = setupSection({
			os: 'ios',
			version: '17.5',
			statuses: [{ supported: true, enabled: false, prfSupported: false }],
			requestEnableProvider: jest.fn(async () => ({ enabled: null, openedSettings: true })),
		});

		await waitFor(() => {
			expect(screen.getByText('passkey.settings.enable')).toBeTruthy();
		});
		expect(screen.getByTestId('PasskeySettingsLockIcon')).toBeTruthy();
		expect(screen.getByText('passkey.settings.iosPrfMissing')).toBeTruthy();

		await pressSettingsButton();

		expect(requestEnableProvider).toHaveBeenCalledTimes(1);
		expect(openProviderSettings).not.toHaveBeenCalled();
	});

	it('shows the enable label and opens credential-provider settings on Android 14+ when disabled', async () => {
		const { getProviderStatus, openProviderSettings } = setupSection({
			os: 'android',
			version: 34,
			statuses: [{ supported: true, enabled: false, prfSupported: true }],
			includeRequestEnable: false,
		});

		await waitFor(() => {
			expect(screen.getByText('passkey.settings.enable')).toBeTruthy();
		});
		expect(screen.queryByText('passkey.settings.enabled')).toBeNull();
		expect(screen.getByTestId('PasskeySettingsLockIcon')).toBeTruthy();
		expect(screen.queryByText('passkey.settings.iosPrfMissing')).toBeNull();

		await pressSettingsButton();

		expect(openProviderSettings).toHaveBeenCalledTimes(1);
		expect(getProviderStatus).toHaveBeenCalledTimes(2);
	});

	it('shows open settings copy on Android 14+ when already enabled', async () => {
		const { openProviderSettings } = setupSection({
			os: 'android',
			version: 34,
			statuses: [{ supported: true, enabled: true, prfSupported: true }],
			includeRequestEnable: false,
		});

		await waitFor(() => {
			expect(screen.getByText('passkey.settings.enabled')).toBeTruthy();
		});
		expect(screen.getByText('passkey.settings.open')).toBeTruthy();

		await pressSettingsButton();

		expect(openProviderSettings).toHaveBeenCalledTimes(1);
	});

	it('renders nothing on unsupported OS versions', async () => {
		setupSection({
			os: 'ios',
			version: '16.6',
			statuses: [{ supported: false, enabled: null, prfSupported: false }],
			includeRequestEnable: false,
		});

		await act(async () => {
			await Promise.resolve();
		});
		expect(screen.queryByTestId('PasskeySettingsSection')).toBeNull();
	});
});
