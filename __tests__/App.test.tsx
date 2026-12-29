import { DeviceEventEmitter, Linking, Platform } from 'react-native';
import React, { ReactNode } from 'react';
import { act, render, renderAsync, screen } from '@testing-library/react-native';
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
	publishAllOwnedPubkys: jest.fn(),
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

test('renders correctly', async () => {
	render(<App />);

	expect(screen.getByTestId('RootNavigator')).toBeTruthy();
});

describe('Android full-app link handoff', () => {
	beforeEach(() => {
		jest.replaceProperty(Platform, 'OS', 'android');
		jest.clearAllMocks();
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
});
