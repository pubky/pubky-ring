import { AppState, DeviceEventEmitter, Linking, Platform, type AppStateStatus } from 'react-native';
import React, { ReactNode } from 'react';
import { act, render, renderAsync, screen, waitFor } from '@testing-library/react-native';
import { authLink } from '../src/authLink/native';

jest.mock('../src/authLink/native', () => {
	require('react-native').NativeModules.PubkyAuthLink = { takePendingLink: jest.fn() };
	return jest.requireActual('../src/authLink/native');
});

jest.mock('../src/navigation/RootNavigator.tsx', () => {
	const ReactMock = require('react');
	const { View } = require('react-native');

	return {
		__esModule: true,
		default: () => ReactMock.createElement(View, { testID: 'RootNavigator' }),
	};
});

const mockState = {
	settings: {
		theme: 'dark',
		isOnline: true,
	},
};

const mockDispatch = jest.fn();

jest.mock('react-redux', () => ({
	__esModule: true,
	useDispatch: () => mockDispatch,
	useSelector: (selector: (state: typeof mockState) => unknown) => selector(mockState),
	shallowEqual: jest.fn(),
}));

jest.mock('../src/store/selectors/settingsSelectors.ts', () => ({
	__esModule: true,
	getTheme: (state: typeof mockState) => state.settings.theme,
	getIsOnline: (state: typeof mockState) => state.settings.isOnline,
}));

jest.mock('../src/store/slices/settingsSlice.ts', () => ({
	__esModule: true,
	updateIsOnline: (payload: unknown) => ({ type: 'settings/updateIsOnline', payload }),
}));

jest.mock('../src/store/slices/pubkysSlice.ts', () => ({
	__esModule: true,
	setDeepLink: (payload: unknown) => ({ type: 'pubky/setDeepLink', payload }),
}));

jest.mock('../src/utils/helpers.ts', () => ({
	__esModule: true,
	checkNetworkConnection: jest.fn(),
}));

jest.mock('../src/utils/pubky.ts', () => ({
	__esModule: true,
	clearDeletedSessions: jest.fn(),
	publishAllOwnedPubkys: jest.fn(),
}));

jest.mock('../src/utils/manageInRing.ts', () => ({
	__esModule: true,
	finishManageInRing: jest.fn(),
	resumeAllDispatch: jest.fn(),
	resumeSkippedDispatch: jest.fn(),
}));

jest.mock('../src/utils/keychain.ts', () => ({
	__esModule: true,
	getKeychainWipeEpoch: jest.fn(() => 0),
	isKeychainWipeActiveOrCompleted: jest.fn(() => false),
	migrateAllPubkyKeychainEntries: jest.fn(async () => ({
		migrated: 0,
		alreadyMigrated: 0,
		deferred: 0,
		failed: 0,
	})),
}));

jest.mock('../src/utils/store-helpers.ts', () => ({
	__esModule: true,
	getAllPubkysFromStore: jest.fn(() => ({})),
}));

jest.mock('../src/utils/inputParser.ts', () => ({
	__esModule: true,
	parseInput: jest.fn(async input => ({ rawInput: input })),
}));

jest.mock('../src/passkey/usePasskeySnapshotSync.ts', () => ({
	__esModule: true,
	usePasskeySnapshotSync: jest.fn(),
}));

jest.mock('@react-native-community/netinfo', () => ({
	__esModule: true,
	default: {
		addEventListener: jest.fn(() => jest.fn()),
	},
}));

jest.mock('react-native-safe-area-context', () => {
	const ReactMock = require('react');
	const { View } = require('react-native');

	return {
		__esModule: true,
		SafeAreaProvider: ({ children }: { children?: ReactNode }) =>
			ReactMock.createElement(View, null, children),
		SafeAreaView: ({ children }: { children?: ReactNode }) => ReactMock.createElement(View, null, children),
		useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
		useSafeAreaFrame: () => ({ x: 0, y: 0, width: 320, height: 640 }),
	};
});

jest.mock('@synonymdev/react-native-toast', () => ({
	__esModule: true,
	configureToast: jest.fn(),
	showToast: jest.fn(),
}));

jest.mock('react-i18next', () => ({
	__esModule: true,
	useTranslation: () => ({
		t: (key: string) => key,
	}),
}));

import App from '../App';
import NetInfo, { type NetInfoState } from '@react-native-community/netinfo';
import { parseInput } from '../src/utils/inputParser';
import { finishManageInRing, resumeAllDispatch, resumeSkippedDispatch } from '../src/utils/manageInRing';

test('renders correctly', async () => {
	render(<App />);

	expect(screen.getByTestId('RootNavigator')).toBeTruthy();
});

describe('a link that opens the app', () => {
	const link = 'pubkyauth://signin_grant?cid=example.app';
	const newer = 'pubkyauth://signin_grant?cid=other.example';
	const hear = (url: string): void => {
		jest.mocked(Linking.addEventListener).mock.lastCall![1]({ url });
	};
	const handled = (): string[] =>
		mockDispatch.mock.calls
			.filter(([action]) => action.type === 'pubky/setDeepLink')
			.map(([action]) => JSON.parse(action.payload).rawInput);
	let read = (_url: string | null): void => undefined;
	/** Holds the next parse until the returned call. */
	const holdParse = (): (() => void) => {
		const { promise, resolve } = Promise.withResolvers<void>();
		jest.mocked(parseInput).mockImplementationOnce(input => promise.then(() => parseInput(input, 'deeplink')));
		return resolve;
	};

	beforeEach(() => {
		mockDispatch.mockClear();
		jest.mocked(Linking.getInitialURL).mockReturnValueOnce(
			new Promise(resolve => {
				read = resolve;
			}),
		);
		render(<App />);
	});

	it('is handled when it is read at the start', async () => {
		await act(async () => read(link));
		expect(handled()).toEqual([link]);
	});

	it('is handled once when it is heard, too', async () => {
		hear(link);
		await act(async () => read(link));
		expect(handled()).toEqual([link]);
	});

	it('gives way to a newer one heard before it was read', async () => {
		hear(newer);
		await act(async () => read(link));
		expect(handled()).toEqual([newer]);
	});

	it('gives way to a newer one while it is parsed', async () => {
		const parsed = holdParse();
		await act(async () => read(link));
		await act(async () => hear(newer));
		await act(async () => parsed());
		expect(handled()).toEqual([newer]);
	});

	it('is handled once when it comes again, after another one, while it is parsed', async () => {
		const parsed = holdParse();
		await act(async () => hear(link));
		await act(async () => hear(newer));
		await act(async () => hear(link));
		await act(async () => parsed());
		expect(handled()).toEqual([newer, link]);
	});

	it.each(['pubkyring://', 'pubkyring:', 'pubkyring:/', 'pubkyring:///', 'PubkyRing://'])(
		'only opens the app when it is %s, also while another one is parsed',
		async bare => {
			await act(async () => hear(bare));
			await act(async () => read(bare));
			expect(handled()).toEqual([]);

			const parsed = holdParse();
			await act(async () => hear(link));
			await act(async () => hear(bare));
			await act(async () => parsed());
			expect(handled()).toEqual([link]);
		},
	);

	it.each(['pubkyring://unknown', 'pubkyring://?a=b', 'pubkyring:////', 'pubkyauth://'])(
		'is handled when it is %s',
		async other => {
			await act(async () => hear(other));
			expect(handled()).toEqual([other]);
		},
	);

	it('is dropped when the app goes away while it is read or parsed', async () => {
		const parsed = holdParse();
		await act(async () => hear(link));
		screen.unmount();
		await act(async () => parsed());
		await act(async () => read(newer));
		expect(handled()).toEqual([]);
	});
});

test('goes on at the start with a take-over that was stopped', async () => {
	jest.mocked(finishManageInRing).mockClear();
	render(<App />);

	await waitFor(() => expect(jest.mocked(finishManageInRing).mock.calls).toEqual([[mockDispatch]]));
});

test('makes up for a run left out while offline once the connection is back', () => {
	render(<App />);
	const report = jest.mocked(NetInfo.addEventListener).mock.lastCall![0];
	report({ isConnected: false } as NetInfoState);
	expect(resumeSkippedDispatch).not.toHaveBeenCalled();
	report({ isConnected: true } as NetInfoState);
	expect(jest.mocked(resumeSkippedDispatch).mock.calls).toEqual([[mockDispatch]]);
});

test("runs the signers' periodic work at the start and at each return, a stopped take-over only at the start", async () => {
	const listeners = new Set<(state: AppStateStatus) => void>();
	const addListener = jest.spyOn(AppState, 'addEventListener').mockImplementation((_event, listener) => {
		listeners.add(listener);
		return { remove: () => listeners.delete(listener) };
	});
	const change = (...states: AppStateStatus[]): void =>
		states.forEach(state => listeners.forEach(listener => listener(state)));
	jest.mocked(finishManageInRing).mockClear();
	jest.mocked(resumeAllDispatch).mockClear();
	render(<App />);
	await waitFor(() => expect(resumeAllDispatch).toHaveBeenCalledTimes(1));

	// A system prompt over Ring, as for Face ID, is no return.
	change('inactive', 'active');
	expect(resumeAllDispatch).toHaveBeenCalledTimes(1);
	change('inactive', 'background', 'active', 'active');
	expect(resumeAllDispatch).toHaveBeenCalledTimes(2);
	change('background', 'active');
	expect(jest.mocked(resumeAllDispatch).mock.calls).toEqual([[mockDispatch], [mockDispatch], [mockDispatch]]);
	expect(finishManageInRing).toHaveBeenCalledTimes(1);
	addListener.mockRestore();
});

describe('Android full-app link handoff', () => {
	beforeEach(() => {
		jest.replaceProperty(Platform, 'OS', 'android');
		jest.clearAllMocks();
		jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() });
		jest.spyOn(Linking, 'getInitialURL');
	});

	afterEach(() => jest.restoreAllMocks());

	it.each(['before', 'after'])('routes a link once when MainActivity resumes %s mount', async order => {
		const url = 'pubkyring://invite/ABCD-1234-ABCD';
		let pending = order === 'before' ? url : null;
		jest.mocked(authLink.takePendingLink).mockImplementation(async () => {
			const link = pending;
			pending = null;
			return link;
		});
		await renderAsync(<App />);
		expect(mockDispatch).toHaveBeenCalledTimes(order === 'before' ? 1 : 0);
		if (order === 'after') pending = url;
		await act(async () => {
			DeviceEventEmitter.emit('PubkyAppLinkReady');
			DeviceEventEmitter.emit('PubkyAppLinkReady');
		});
		expect(Linking.getInitialURL).not.toHaveBeenCalled();
		expect(mockDispatch).toHaveBeenCalledTimes(1);
		expect(mockDispatch).toHaveBeenCalledWith({
			type: 'pubky/setDeepLink',
			payload: JSON.stringify({ rawInput: url }),
		});
	});

	it('goes by the newest link, and leaves out one that only opens the app', async () => {
		const links = ['pubkyring://invite/ABCD-1234-ABCD', 'pubkyring://invite/EFGH-5678-EFGH', 'pubkyring://'];
		const parsed = Promise.withResolvers<void>();
		jest.mocked(parseInput).mockImplementationOnce(input => parsed.promise.then(() => parseInput(input, 'deeplink')));
		jest.mocked(authLink.takePendingLink).mockImplementation(async () => links.shift() ?? null);
		await renderAsync(<App />);
		for (let link = 0; link < 2; link += 1) {
			await act(async () => {
				DeviceEventEmitter.emit('PubkyAppLinkReady');
			});
		}
		await act(async () => parsed.resolve());
		expect(mockDispatch.mock.calls).toEqual([
			[{ type: 'pubky/setDeepLink', payload: JSON.stringify({ rawInput: 'pubkyring://invite/EFGH-5678-EFGH' }) }],
		]);
	});

	it('goes by the newest link also when Android recreates the app while an older one is parsed', async () => {
		const links = ['pubkyring://invite/ABCD-1234-ABCD', 'pubkyring://invite/EFGH-5678-EFGH'];
		const parsed = Promise.withResolvers<void>();
		jest.mocked(parseInput).mockImplementationOnce(input => parsed.promise.then(() => parseInput(input, 'deeplink')));
		jest.mocked(authLink.takePendingLink).mockImplementation(async () => links.shift() ?? null);
		await renderAsync(<App />);
		await screen.unmountAsync();
		await renderAsync(<App />);
		await act(async () => parsed.resolve());
		expect(mockDispatch.mock.calls).toEqual([
			[{ type: 'pubky/setDeepLink', payload: JSON.stringify({ rawInput: 'pubkyring://invite/EFGH-5678-EFGH' }) }],
		]);
	});
});
