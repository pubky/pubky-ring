import React from 'react';
import { AppState, Platform } from 'react-native';
import { act, render, waitFor } from '@testing-library/react-native';
import { usePasskeySnapshotSync } from '../src/passkey/usePasskeySnapshotSync';
import {
	getPasskeyProviderStatus,
	isPasskeyProviderPlatformSupported,
	writePasskeySnapshot,
} from '../src/passkey/native';

const mockState = {
	pubky: {
		pubkys: {
			'pk:o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo': {
				name: 'Alice',
				signedUp: true,
			},
		},
	},
	settings: {
		autoAuth: false,
		requireDeviceAuth: true,
		alwaysShowAuthDetails: false,
	},
};

jest.mock('react-redux', () => ({
	shallowEqual: (a: Record<string, unknown>, b: Record<string, unknown>) =>
		Object.keys(a).length === Object.keys(b).length &&
		Object.keys(a).every(key => a[key] === b[key]),
	useSelector: (selector: (state: typeof mockState) => unknown) => selector(mockState),
}));

jest.mock('../src/store/selectors/pubkySelectors', () => ({
	getAuthorizablePubkys: (state: typeof mockState) => state.pubky.pubkys,
	getPubkyName: (_state: typeof mockState, key: string) =>
		mockState.pubky.pubkys[key as keyof typeof mockState.pubky.pubkys]?.name ?? '',
}));

jest.mock('../src/store/selectors/settingsSelectors', () => ({
	getAutoAuth: (state: typeof mockState) => state.settings.autoAuth,
	getRequireDeviceAuth: (state: typeof mockState) => state.settings.requireDeviceAuth,
	getAlwaysShowAuthDetails: (state: typeof mockState) => state.settings.alwaysShowAuthDetails,
}));

jest.mock('../src/passkey/native', () => ({
	getPasskeyProviderStatus: jest.fn(),
	isPasskeyProviderPlatformSupported: jest.fn(),
	writePasskeySnapshot: jest.fn(),
}));

type AppStateListener = (state: string) => void;

const Harness = (): null => {
	usePasskeySnapshotSync();
	return null;
};

describe('usePasskeySnapshotSync', () => {
	const originalOs = Platform.OS;
	let appStateListeners: AppStateListener[];
	let addEventListenerSpy: jest.SpyInstance;

	const emitAppState = (state: string): void => {
		for (const listener of [...appStateListeners]) {
			listener(state);
		}
	};

	beforeEach(() => {
		jest.clearAllMocks();
		appStateListeners = [];
		addEventListenerSpy = jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, listener) => {
			appStateListeners.push(listener as AppStateListener);
			return {
				remove: () => {
					appStateListeners = appStateListeners.filter(fn => fn !== listener);
				},
			} as ReturnType<typeof AppState.addEventListener>;
		});
		Object.defineProperty(Platform, 'OS', { configurable: true, value: 'ios' });
		jest.mocked(isPasskeyProviderPlatformSupported).mockReturnValue(true);
		jest.mocked(writePasskeySnapshot).mockResolvedValue(true);
		jest.mocked(getPasskeyProviderStatus).mockResolvedValue({
			supported: true,
			enabled: false,
			prfSupported: true,
		});
	});

	afterEach(() => {
		addEventListenerSpy.mockRestore();
		Object.defineProperty(Platform, 'OS', { configurable: true, value: originalOs });
		jest.restoreAllMocks();
	});

	it('republishes the stored snapshot on iOS when the provider becomes enabled after returning from Settings', async () => {
		jest
			.mocked(getPasskeyProviderStatus)
			.mockResolvedValueOnce({ supported: true, enabled: false, prfSupported: true })
			.mockResolvedValueOnce({ supported: true, enabled: true, prfSupported: true })
			.mockResolvedValueOnce({ supported: true, enabled: true, prfSupported: true });

		render(<Harness />);

		await waitFor(() => {
			expect(writePasskeySnapshot).toHaveBeenCalledTimes(1);
			expect(getPasskeyProviderStatus).toHaveBeenCalledTimes(1);
		});

		await act(async () => {
			emitAppState('background');
		});
		expect(writePasskeySnapshot).toHaveBeenCalledTimes(1);

		await act(async () => {
			emitAppState('active');
		});
		await waitFor(() => {
			expect(writePasskeySnapshot).toHaveBeenCalledTimes(2);
		});
		expect(jest.mocked(writePasskeySnapshot).mock.calls[1][0]).toBe(
			jest.mocked(writePasskeySnapshot).mock.calls[0][0],
		);

		// Subsequent foregrounds while already enabled stay idempotent (no redundant JS write).
		await act(async () => {
			emitAppState('active');
		});
		await waitFor(() => {
			expect(getPasskeyProviderStatus).toHaveBeenCalledTimes(3);
		});
		expect(writePasskeySnapshot).toHaveBeenCalledTimes(2);
	});

	it('republishes on iOS foreground when the previous snapshot write failed', async () => {
		jest
			.mocked(writePasskeySnapshot)
			.mockResolvedValueOnce(false)
			.mockResolvedValueOnce(true);
		jest
			.mocked(getPasskeyProviderStatus)
			.mockResolvedValue({ supported: true, enabled: true, prfSupported: true });

		render(<Harness />);

		await waitFor(() => {
			expect(writePasskeySnapshot).toHaveBeenCalledTimes(1);
			expect(getPasskeyProviderStatus).toHaveBeenCalledTimes(1);
		});

		await act(async () => {
			emitAppState('active');
		});
		await waitFor(() => {
			expect(writePasskeySnapshot).toHaveBeenCalledTimes(2);
		});
	});

	it('writes a new snapshot once a pubky of another app has become one of Ring', async () => {
		const pubky = Object.values(mockState.pubky.pubkys)[0] as { sourceApp?: string };
		pubky.sourceApp = 'to.bitkit';
		const { rerender } = render(<Harness />);
		await waitFor(() => expect(writePasskeySnapshot).toHaveBeenCalledTimes(1));
		expect(jest.mocked(writePasskeySnapshot).mock.calls[0][0]).toContain('to.bitkit');

		delete pubky.sourceApp;
		rerender(<Harness />);
		await waitFor(() => expect(writePasskeySnapshot).toHaveBeenCalledTimes(2));
		expect(jest.mocked(writePasskeySnapshot).mock.calls[1][0]).not.toContain('to.bitkit');
	});

	it('does not subscribe to AppState foreground checks on Android', async () => {
		Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' });

		render(<Harness />);

		await waitFor(() => {
			expect(writePasskeySnapshot).toHaveBeenCalledTimes(1);
		});
		expect(getPasskeyProviderStatus).not.toHaveBeenCalled();
		expect(appStateListeners).toHaveLength(0);
	});
});
