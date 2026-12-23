import 'react-native';
import React, { ReactNode } from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import { render, screen, waitFor } from '@testing-library/react-native';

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

jest.mock('react-redux', () => ({
	__esModule: true,
	useDispatch: () => jest.fn(),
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
	publishAllOwnedPubkys: jest.fn(),
}));

jest.mock('../src/utils/manageInRing.ts', () => ({
	__esModule: true,
	finishManageInRing: jest.fn(),
	resumeAllDispatch: jest.fn(),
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
	resetUnlistedSessionSecrets: jest.fn(async () => undefined),
}));

jest.mock('../src/utils/store-helpers.ts', () => ({
	__esModule: true,
	getAllPubkysFromStore: jest.fn(() => ({})),
	getPubkyDataFromStore: jest.fn((pubky: string) => (pubky === 'listed' ? {} : undefined)),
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
		SafeAreaView: ({ children }: { children?: ReactNode }) =>
			ReactMock.createElement(View, null, children),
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
import { resetUnlistedSessionSecrets } from '../src/utils/keychain';
import { finishManageInRing, resumeAllDispatch } from '../src/utils/manageInRing';

test('renders correctly', async () => {
	render(<App />);

	expect(screen.getByTestId('RootNavigator')).toBeTruthy();
});

test('goes on at the start with a take-over that was stopped', async () => {
	jest.mocked(finishManageInRing).mockClear();
	render(<App />);

	await waitFor(() => expect(finishManageInRing).toHaveBeenCalledTimes(1));
});

test('clears at the start what a failed deletion left of a session', async () => {
	jest.mocked(resetUnlistedSessionSecrets).mockClear();
	render(<App />);

	await waitFor(() => expect(resetUnlistedSessionSecrets).toHaveBeenCalledTimes(1));
	const [isListed] = jest.mocked(resetUnlistedSessionSecrets).mock.calls[0];
	expect([isListed('listed'), isListed('deleted')]).toEqual([true, false]);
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
	expect(resumeAllDispatch).toHaveBeenCalledTimes(3);
	expect(finishManageInRing).toHaveBeenCalledTimes(1);
	addListener.mockRestore();
});
