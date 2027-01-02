import React from 'react';
import { AppState, Platform } from 'react-native';
import { act, render, waitFor } from '@testing-library/react-native';
import { usePasskeySnapshotSync } from '../src/passkey/usePasskeySnapshotSync';
import {
	getPasskeyProviderStatus,
	isPasskeyProviderPlatformSupported,
	writePasskeySnapshot,
} from '../src/passkey/native';
import { isManagedHere, watchInstallIds } from '../src/utils/dispatch';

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

const mockStorage = new Map<string, string>();
let mockStorageFails = false;
jest.mock('react-native-mmkv', () => ({
	createMMKV: () => ({
		getString: (key: string) => mockStorage.get(key),
		set: (key: string, value: string) => {
			if (mockStorageFails) throw new Error('full');
			mockStorage.set(key, value);
		},
	}),
}));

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

jest.mock('../src/utils/dispatch', () => ({ isManagedHere: jest.fn(), watchInstallIds: jest.fn() }));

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
		mockStorage.clear();
		mockStorageFails = false;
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
		jest.mocked(isManagedHere).mockReset().mockResolvedValue(false);
		jest.mocked(watchInstallIds).mockReset().mockReturnValue(jest.fn());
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

	const written = (): (boolean | undefined)[] =>
		jest.mocked(writePasskeySnapshot).mock.calls.map(([json]) => JSON.parse(json).identities[0]?.managedHere);

	it('writes whether Ring manages a pubky, read anew as Ring comes to the front or leaves it', async () => {
		jest.mocked(isManagedHere).mockResolvedValue(true);
		render(<Harness />);
		await waitFor(() => expect(written()).toStrictEqual([true]));
		expect(isManagedHere).toHaveBeenCalledWith(Object.keys(mockState.pubky.pubkys)[0]);

		// Nothing is written while nothing changes.
		await act(async () => emitAppState('active'));
		expect(isManagedHere).toHaveBeenCalledTimes(2);
		expect(written()).toStrictEqual([true]);

		jest.mocked(isManagedHere).mockResolvedValue(false);
		await act(async () => emitAppState('background'));
		expect(written()).toStrictEqual([true, undefined]);
	});

	it('reads anew at once when a signer ID was saved, and stops watching with the screen', async () => {
		const stop = jest.fn();
		jest.mocked(watchInstallIds).mockReturnValue(stop);
		const screen = render(<Harness />);
		await waitFor(() => expect(written()).toStrictEqual([undefined]));

		jest.mocked(isManagedHere).mockResolvedValue(true);
		const [onSaved] = jest.mocked(watchInstallIds).mock.calls[0];
		await act(async () => onSaved());
		await waitFor(() => expect(written()).toStrictEqual([undefined, true]));

		screen.unmount();
		expect(stop).toHaveBeenCalledTimes(1);
	});

	it('writes the snapshot when the read fails', async () => {
		jest.mocked(isManagedHere).mockRejectedValue(new Error('locked'));
		render(<Harness />);
		await waitFor(() => expect(written()).toStrictEqual([undefined]));
	});

	it.each([
		['cannot tell', (): Promise<undefined> => Promise.resolve(undefined)],
		['fails', (): Promise<never> => Promise.reject(new Error('locked'))],
	])('keeps the last answer when a later read %s', async (_, unreadable) => {
		jest.mocked(isManagedHere).mockResolvedValue(true);
		render(<Harness />);
		await waitFor(() => expect(written()).toStrictEqual([true]));

		jest.mocked(isManagedHere).mockImplementation(unreadable);
		await act(async () => emitAppState('background'));
		await act(async () => {}); // the read ends after the render that started it
		expect(isManagedHere).toHaveBeenCalledTimes(2);
		expect(written()).toStrictEqual([true]);
	});

	/** The hook as a new start of Ring loads it: nothing that its module kept in memory is left. */
	const restarted = (): React.ReactElement => {
		let useSync = usePasskeySnapshotSync;
		const native = jest.requireMock('../src/passkey/native');
		const dispatch = jest.requireMock('../src/utils/dispatch');
		jest.isolateModules(() => {
			// Only the hook's own modules are loaded anew.
			jest.doMock('react', () => React);
			jest.doMock('react-native', () => ({ AppState, Platform }));
			jest.doMock('../src/passkey/native', () => native);
			jest.doMock('../src/utils/dispatch', () => dispatch);
			useSync = require('../src/passkey/usePasskeySnapshotSync').usePasskeySnapshotSync;
		});
		const Restarted = (): null => {
			useSync();
			return null;
		};
		return <Restarted />;
	};

	it.each([
		['cannot be read', '{', false],
		['is no list of keys', '{"pk":true}', false],
		['cannot be written', '[]', true],
	])('writes the fresh answers when what was kept %s', async (_, kept, fails) => {
		mockStorage.set('managedHere', kept);
		mockStorageFails = fails;
		jest.spyOn(console, 'warn').mockImplementation(() => undefined);
		jest.mocked(isManagedHere).mockResolvedValue(true);
		render(<Harness />);
		await waitFor(() => expect(written()).toStrictEqual([true]));

		// An answer that can't be read still keeps the last one.
		jest.mocked(isManagedHere).mockResolvedValue(undefined);
		await act(async () => emitAppState('background'));
		await act(async () => {});
		expect(written()).toStrictEqual([true]);
	});

	it.each([
		['cannot tell', (): Promise<undefined> => Promise.resolve(undefined)],
		['fails', (): Promise<never> => Promise.reject(new Error('locked'))],
	])('keeps the answer from before Ring was closed when the first read %s', async (_, unreadable) => {
		jest.mocked(isManagedHere).mockResolvedValue(true);
		const first = render(<Harness />);
		await waitFor(() => expect(written()).toStrictEqual([true]));
		first.unmount();

		jest.mocked(isManagedHere).mockImplementation(unreadable);
		const second = render(restarted());
		await waitFor(() => expect(written()).toStrictEqual([true, true]));

		// Only a known answer changes it, and that one stays, too.
		jest.mocked(isManagedHere).mockResolvedValue(false);
		await act(async () => emitAppState('background'));
		await waitFor(() => expect(written()).toStrictEqual([true, true, undefined]));
		second.unmount();
		jest.mocked(isManagedHere).mockImplementation(unreadable);
		render(restarted());
		await waitFor(() => expect(written()).toStrictEqual([true, true, undefined, undefined]));
	});

	it('does not bring a removed pubky back through its last answer', async () => {
		const { pubkys } = mockState.pubky;
		jest.mocked(isManagedHere).mockResolvedValue(true);
		const screen = render(<Harness />);
		await waitFor(() => expect(written()).toStrictEqual([true]));

		jest.mocked(isManagedHere).mockResolvedValue(undefined);
		mockState.pubky.pubkys = {} as typeof pubkys;
		screen.rerender(<Harness />);
		await waitFor(() => expect(writePasskeySnapshot).toHaveBeenCalledTimes(2));
		expect(JSON.parse(jest.mocked(writePasskeySnapshot).mock.calls[1][0]).identities).toEqual([]);

		// Back again, as after an import: nothing is left of the old answer.
		mockState.pubky.pubkys = { ...pubkys };
		screen.rerender(<Harness />);
		await waitFor(() => expect(writePasskeySnapshot).toHaveBeenCalledTimes(3));
		expect(written()[2]).toBeUndefined();
	});

	it('does not let an older read that ends later overwrite a newer one', async () => {
		const older = Promise.withResolvers<boolean>();
		jest.mocked(isManagedHere).mockReturnValueOnce(older.promise).mockResolvedValue(true);
		render(<Harness />);
		expect(writePasskeySnapshot).not.toHaveBeenCalled();

		await act(async () => emitAppState('active'));
		await act(async () => older.resolve(false));
		expect(written()).toStrictEqual([true]);
	});

	it('does not subscribe to AppState foreground checks on Android', async () => {
		Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' });

		render(<Harness />);

		await waitFor(() => {
			expect(writePasskeySnapshot).toHaveBeenCalledTimes(1);
		});
		expect(getPasskeyProviderStatus).not.toHaveBeenCalled();
		expect(isManagedHere).not.toHaveBeenCalled();
		expect(appStateListeners).toHaveLength(0);
	});
});
