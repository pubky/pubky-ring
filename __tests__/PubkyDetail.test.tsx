import React from 'react';
import { render, screen } from '@testing-library/react-native';
import { PubkyDetail } from '../src/components/PubkyDetail/PubkyDetail';
import { EBackupPreference } from '../src/types/pubky';

jest.mock('../src/components/PubkyDetail/PubkyDetailCard.tsx', () => {
	const ReactMock = require('react');
	const { View } = require('react-native');

	return {
		__esModule: true,
		default: () => ReactMock.createElement(View, { testID: 'PubkyDetailCard' }),
	};
});

const mockLoadApps = jest.fn();
jest.mock('../src/components/PubkyDetail/AuthorizedGrantList.tsx', () => {
	const ReactMock = require('react');
	const { View } = require('react-native');

	return {
		__esModule: true,
		default: function List() {
			// It loads the apps when it is shown.
			ReactMock.useEffect(() => mockLoadApps(), []);
			return ReactMock.createElement(View, { testID: 'AuthorizedGrantList' });
		},
	};
});

jest.mock('../src/components/SafeAreaInset.tsx', () => {
	const ReactMock = require('react');
	const { View } = require('react-native');

	return {
		__esModule: true,
		default: () => ReactMock.createElement(View, { testID: 'BottomSafeAreaInset' }),
	};
});

jest.mock('../src/components/AppHeader.tsx', () => ({
	__esModule: true,
	HEADER_HEIGHT: 56,
}));

jest.mock('../src/sheets/sheetNavigation.tsx', () => ({
	__esModule: true,
	showSheet: jest.fn(),
}));

jest.mock('../src/utils/sheetHelpers.ts', () => ({
	__esModule: true,
	showBackupSheet: jest.fn(),
}));

const pubkyData = {
	pubky: 'test-pubky',
	name: 'Test Pubky',
	homeserver: '',
	signedUp: false,
	signupToken: '',
	image: '',
	sessions: [],
	backupPreference: EBackupPreference.unknown,
	isBackedUp: false,
};

describe('PubkyDetail', () => {
	it('leaves it to the list whether a pubky without a homeserver has authorized apps', () => {
		render(<PubkyDetail pubkyData={pubkyData} onQRPress={jest.fn()} />);

		expect(screen.getByTestId('AuthorizedGrantList')).toBeTruthy();
		expect(screen.getByTestId('BottomSafeAreaInset')).toBeTruthy();
	});

	it('shows authorized apps when the pubky is configured', () => {
		render(
			<PubkyDetail
				pubkyData={{ ...pubkyData, homeserver: 'https://homeserver.example', signedUp: true }}
				onQRPress={jest.fn()}
			/>,
		);

		expect(screen.getByTestId('AuthorizedGrantList')).toBeTruthy();
	});

	it('loads the authorized apps once a sign-in ends while the page is open', () => {
		const { rerender } = render(<PubkyDetail pubkyData={pubkyData} onQRPress={jest.fn()} />);
		mockLoadApps.mockClear();
		rerender(<PubkyDetail pubkyData={{ ...pubkyData, name: 'Renamed' }} onQRPress={jest.fn()} />);
		expect(mockLoadApps).not.toHaveBeenCalled();
		rerender(<PubkyDetail pubkyData={{ ...pubkyData, signedUp: true }} onQRPress={jest.fn()} />);
		expect(mockLoadApps).toHaveBeenCalledTimes(1);
	});

	it('hides authorized apps for an adopted pubky', () => {
		render(
			<PubkyDetail
				pubkyData={{ ...pubkyData, signedUp: true, sourceApp: 'example.app' }}
				onQRPress={jest.fn()}
			/>,
		);

		expect(screen.queryByTestId('AuthorizedGrantList')).toBeNull();
	});
});
