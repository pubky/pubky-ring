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
		default: ({ text, ...props }: { text: string }) =>
			ReactMock.createElement(Pressable, props, ReactMock.createElement(Text, null, text)),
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
		setPlatform('ios', '18.2');
		const getProviderStatus = jest
			.fn()
			.mockResolvedValueOnce({ supported: true, enabled: false, prfSupported: true })
			.mockResolvedValueOnce({ supported: true, enabled: true, prfSupported: true });
		const requestEnableProvider = jest.fn(async () => ({ enabled: true, openedSettings: false }));
		const openProviderSettings = jest.fn(async () => true);
		NativeModules.PubkyPasskey = {
			getProviderStatus,
			requestEnableProvider,
			openProviderSettings,
		};

		render(<PasskeySettingsSection />);

		await waitFor(() => {
			expect(screen.getByText('passkey.settings.disabled')).toBeTruthy();
		});
		expect(screen.getByText('passkey.settings.enable')).toBeTruthy();

		await act(async () => {
			fireEvent.press(screen.getByTestId('PasskeyProviderSettingsButton'));
		});

		expect(requestEnableProvider).toHaveBeenCalledTimes(1);
		expect(openProviderSettings).not.toHaveBeenCalled();
		expect(getProviderStatus).toHaveBeenCalledTimes(2);
		expect(screen.getByText('passkey.settings.enabled')).toBeTruthy();
		expect(screen.getByText('passkey.settings.open')).toBeTruthy();
	});

	it('does not double-open Settings on iOS 18+ when native already fell back to Settings', async () => {
		setPlatform('ios', '26.5');
		const getProviderStatus = jest.fn(async () => ({
			supported: true,
			enabled: false,
			prfSupported: true,
		}));
		const requestEnableProvider = jest.fn(async () => ({ enabled: false, openedSettings: true }));
		const openProviderSettings = jest.fn(async () => true);
		NativeModules.PubkyPasskey = {
			getProviderStatus,
			requestEnableProvider,
			openProviderSettings,
		};

		render(<PasskeySettingsSection />);

		await waitFor(() => {
			expect(screen.getByText('passkey.settings.enable')).toBeTruthy();
		});

		await act(async () => {
			fireEvent.press(screen.getByTestId('PasskeyProviderSettingsButton'));
		});

		expect(requestEnableProvider).toHaveBeenCalledTimes(1);
		expect(openProviderSettings).not.toHaveBeenCalled();
		expect(screen.getByText('passkey.settings.disabled')).toBeTruthy();
		expect(screen.getByText('passkey.settings.enable')).toBeTruthy();
	});

	it('falls back to opening Settings on iOS 18+ if the in-app request returns false without opening Settings', async () => {
		const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
		setPlatform('ios', '26.5');
		const getProviderStatus = jest.fn(async () => ({
			supported: true,
			enabled: false,
			prfSupported: true,
		}));
		const requestEnableProvider = jest.fn(async () => ({ enabled: false, openedSettings: false }));
		const openProviderSettings = jest.fn(async () => true);
		NativeModules.PubkyPasskey = {
			getProviderStatus,
			requestEnableProvider,
			openProviderSettings,
		};

		render(<PasskeySettingsSection />);

		await waitFor(() => {
			expect(screen.getByText('passkey.settings.enable')).toBeTruthy();
		});

		await act(async () => {
			fireEvent.press(screen.getByTestId('PasskeyProviderSettingsButton'));
		});

		expect(requestEnableProvider).toHaveBeenCalledTimes(1);
		expect(openProviderSettings).toHaveBeenCalledTimes(1);
		expect(warnSpy).toHaveBeenCalled();
		expect(screen.getByText('passkey.settings.disabled')).toBeTruthy();
		expect(screen.getByText('passkey.settings.enable')).toBeTruthy();
	});

	it('falls back to opening Settings on iOS 18+ if the in-app request rejects', async () => {
		const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
		setPlatform('ios', '18.0');
		const getProviderStatus = jest.fn(async () => ({
			supported: true,
			enabled: false,
			prfSupported: true,
		}));
		const requestEnableProvider = jest.fn(async () => {
			throw new Error('prompt failed');
		});
		const openProviderSettings = jest.fn(async () => true);
		NativeModules.PubkyPasskey = {
			getProviderStatus,
			requestEnableProvider,
			openProviderSettings,
		};

		render(<PasskeySettingsSection />);

		await waitFor(() => {
			expect(screen.getByText('passkey.settings.enable')).toBeTruthy();
		});

		await act(async () => {
			fireEvent.press(screen.getByTestId('PasskeyProviderSettingsButton'));
		});

		expect(requestEnableProvider).toHaveBeenCalledTimes(1);
		expect(openProviderSettings).toHaveBeenCalledTimes(1);
		expect(warnSpy).toHaveBeenCalled();
		expect(screen.getByText('passkey.settings.disabled')).toBeTruthy();
	});

	it('opens iOS Settings on iOS 18+ when Ring is already enabled', async () => {
		setPlatform('ios', '18.4');
		const getProviderStatus = jest.fn(async () => ({
			supported: true,
			enabled: true,
			prfSupported: true,
		}));
		const requestEnableProvider = jest.fn(async () => ({ enabled: true, openedSettings: false }));
		const openProviderSettings = jest.fn(async () => true);
		NativeModules.PubkyPasskey = {
			getProviderStatus,
			requestEnableProvider,
			openProviderSettings,
		};

		render(<PasskeySettingsSection />);

		await waitFor(() => {
			expect(screen.getByText('passkey.settings.enabled')).toBeTruthy();
		});
		expect(screen.getByText('passkey.settings.open')).toBeTruthy();

		await act(async () => {
			fireEvent.press(screen.getByTestId('PasskeyProviderSettingsButton'));
		});

		expect(openProviderSettings).toHaveBeenCalledTimes(1);
		expect(requestEnableProvider).not.toHaveBeenCalled();
	});

	it('refreshes enabled status when the app becomes active', async () => {
		setPlatform('ios', '18.1');
		const getProviderStatus = jest
			.fn()
			.mockResolvedValueOnce({ supported: true, enabled: false, prfSupported: true })
			.mockResolvedValueOnce({ supported: true, enabled: true, prfSupported: true });
		NativeModules.PubkyPasskey = {
			getProviderStatus,
			requestEnableProvider: jest.fn(async () => ({ enabled: false, openedSettings: false })),
			openProviderSettings: jest.fn(async () => true),
		};

		render(<PasskeySettingsSection />);

		await waitFor(() => {
			expect(screen.getByText('passkey.settings.disabled')).toBeTruthy();
		});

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

	it('shows the Settings copy and PRF hint on iOS 17', async () => {
		setPlatform('ios', '17.5');
		const getProviderStatus = jest.fn(async () => ({
			supported: true,
			enabled: false,
			prfSupported: false,
		}));
		const requestEnableProvider = jest.fn(async () => ({ enabled: null, openedSettings: true }));
		const openProviderSettings = jest.fn(async () => true);
		NativeModules.PubkyPasskey = {
			getProviderStatus,
			requestEnableProvider,
			openProviderSettings,
		};

		render(<PasskeySettingsSection />);

		await waitFor(() => {
			expect(screen.getByText('passkey.settings.open')).toBeTruthy();
		});
		expect(screen.getByText('passkey.settings.iosPrfMissing')).toBeTruthy();

		await act(async () => {
			fireEvent.press(screen.getByTestId('PasskeyProviderSettingsButton'));
		});

		expect(requestEnableProvider).toHaveBeenCalledTimes(1);
		expect(openProviderSettings).not.toHaveBeenCalled();
	});

	it('keeps the existing Android Settings flow unchanged', async () => {
		setPlatform('android', 34);
		const getProviderStatus = jest.fn(async () => ({
			supported: true,
			enabled: false,
			prfSupported: true,
		}));
		const openProviderSettings = jest.fn(async () => true);
		NativeModules.PubkyPasskey = {
			getProviderStatus,
			openProviderSettings,
		};

		render(<PasskeySettingsSection />);

		await waitFor(() => {
			expect(screen.getByText('passkey.settings.disabled')).toBeTruthy();
		});
		expect(screen.getByText('passkey.settings.open')).toBeTruthy();
		expect(screen.queryByText('passkey.settings.iosPrfMissing')).toBeNull();

		await act(async () => {
			fireEvent.press(screen.getByTestId('PasskeyProviderSettingsButton'));
		});

		expect(openProviderSettings).toHaveBeenCalledTimes(1);
		expect(getProviderStatus).toHaveBeenCalledTimes(2);
	});

	it('renders nothing on unsupported OS versions', async () => {
		setPlatform('ios', '16.6');
		NativeModules.PubkyPasskey = {
			getProviderStatus: jest.fn(async () => ({
				supported: false,
				enabled: null,
				prfSupported: false,
			})),
			openProviderSettings: jest.fn(async () => true),
		};

		render(<PasskeySettingsSection />);

		await act(async () => {
			await Promise.resolve();
		});
		expect(screen.queryByTestId('PasskeySettingsSection')).toBeNull();
	});
});
