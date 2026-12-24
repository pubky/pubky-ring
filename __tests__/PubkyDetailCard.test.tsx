import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react-native';
import { PubkyDetailCard } from '../src/components/PubkyDetail/PubkyDetailCard';
import { manageInRing } from '../src/utils/manageInRing';
import { EBackupPreference, type DispatchNotice } from '../src/types/pubky';

jest.mock('react-redux', () => ({ useDispatch: () => 'dispatch', useSelector: () => false }));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('../src/components/PubkyProfile.tsx', () => ({ __esModule: true, default: () => null }));
jest.mock('../src/components/Button.tsx', () => {
	const ReactMock = require('react');
	const { Text } = require('react-native');
	return {
		__esModule: true,
		default: ({ text, testID, onPress }: { text: string; testID: string; onPress: () => void }) =>
			ReactMock.createElement(Text, { testID, onPress }, text),
	};
});
jest.mock('../src/icons/index.ts', () => ({
	Scan: 'Scan',
	Share: 'Share',
	Shield: 'Shield',
	Trash: 'Trash',
}));
jest.mock('../src/sheets/sheetNavigation.tsx', () => ({ showSheet: jest.fn() }));
jest.mock('../src/store/selectors/pubkySelectors.ts', () => ({
	canPubkyAuthorize: () => true,
	isProcessing: () => false,
}));
jest.mock('../src/utils/helpers.ts', () => ({ shareData: jest.fn() }));
jest.mock('../src/utils/manageInRing.ts', () => ({ manageInRing: jest.fn(async () => undefined) }));

const BUTTON = 'PubkyDetailManageInRingButton';
const renderCard = (data: { dispatchNotice?: DispatchNotice; sourceApp?: string }): Promise<unknown> =>
	Promise.resolve(
		render(
			<PubkyDetailCard
				pubky="pk:abc"
				pubkyData={{
					pubky: 'pk:abc',
					name: 'Anna',
					homeserver: '',
					signedUp: true,
					signupToken: '',
					image: '',
					sessions: [],
					backupPreference: EBackupPreference.unknown,
					isBackedUp: false,
					...data,
				}}
				onQRPress={async () => undefined}
				onDelete={() => undefined}
				onBackup={() => undefined}
			/>,
		),
	);

describe('PubkyDetailCard', () => {
	it.each<DispatchNotice>(['other', 'takeover-failed', 'lost'])(
		'offers to manage the pubky in Ring after %s',
		async dispatchNotice => {
			await renderCard({ dispatchNotice });
			fireEvent.press(screen.getByTestId(BUTTON));
			expect(screen.getByText('manageInRing.action')).toBeTruthy();
			expect(manageInRing).toHaveBeenCalledWith('pk:abc', 'dispatch');
		},
	);

	it('has no such button for a pubky Ring manages or one made in Bitkit', async () => {
		await renderCard({});
		expect(screen.queryByTestId(BUTTON)).toBeNull();
		await renderCard({ dispatchNotice: 'other', sourceApp: 'to.bitkit' });
		expect(screen.queryByTestId(BUTTON)).toBeNull();
		await renderCard({ dispatchNotice: 'lost', sourceApp: 'to.bitkit' });
		expect(screen.queryByTestId(BUTTON)).toBeNull();
	});
});
