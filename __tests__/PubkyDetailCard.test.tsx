import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react-native';
import { ThemeProvider } from 'styled-components/native';
import { PubkyDetailCard } from '../src/components/PubkyDetail/PubkyDetailCard';
import { darkTheme } from '../src/theme';
import { manageInRing } from '../src/utils/manageInRing';
import { EBackupPreference, type DispatchNotice, type ISetPubkyData } from '../src/types/pubky';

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
const renderCard = (data: ISetPubkyData): Promise<unknown> =>
	Promise.resolve(
		render(
			<ThemeProvider theme={darkTheme}>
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
				/>
			</ThemeProvider>,
		),
	);

describe('PubkyDetailCard', () => {
	it.each<DispatchNotice>(['other', 'takeover-failed'])(
		'offers to manage the pubky in Ring after %s',
		async dispatchNotice => {
			await renderCard({ dispatchNotice });
			expect(screen.queryByText('manageInRing.lost')).toBeNull();
			fireEvent.press(screen.getByText('manageInRing.action'));
			expect(manageInRing).toHaveBeenCalledWith('pk:abc', 'dispatch', 'takeOver');
		},
	);

	it('says that the Dispatch lost the account, and offers to set it up again', async () => {
		await renderCard({ dispatchNotice: 'lost' });
		// At any text size: nothing cuts it off.
		expect(screen.getByText('manageInRing.lost').props.numberOfLines).toBeUndefined();
		// Ring manages the pubky already.
		expect(screen.queryByText('manageInRing.action')).toBeNull();
		fireEvent.press(screen.getByText('manageInRing.setUpAgain'));
		expect(manageInRing).toHaveBeenCalledWith('pk:abc', 'dispatch', 'start');
	});

	it('says that the connections cannot be restored, and offers to set the pubky up again', async () => {
		jest.mocked(manageInRing).mockClear();
		await renderCard({ dispatchNotice: 'restore' });
		expect(screen.getByText('auth.dispatchRefused.restore').props.numberOfLines).toBeUndefined();
		expect(screen.queryByText('manageInRing.lost')).toBeNull();
		expect(screen.queryByText('manageInRing.action')).toBeNull();
		expect(manageInRing).not.toHaveBeenCalled();
		fireEvent.press(screen.getByText('manageInRing.setUpAgain'));
		expect(manageInRing).toHaveBeenCalledWith('pk:abc', 'dispatch', 'start');
	});

	it('has no such button for a pubky Ring manages', async () => {
		await renderCard({});
		expect(screen.queryByTestId(BUTTON)).toBeNull();
	});

	it.each<ISetPubkyData>([
		{},
		{ manageInRingAsked: true },
		{ signedUp: false },
		{ dispatchNotice: 'other' },
		// Bitkit manages it, whatever is noted.
		{ dispatchNotice: 'lost' },
		{ dispatchNotice: 'restore' },
	])('offers to manage a pubky made in Bitkit in Ring, also with %j', async data => {
		await renderCard({ ...data, sourceApp: 'to.bitkit' });
		expect(screen.queryByText('manageInRing.lost')).toBeNull();
		expect(screen.queryByText('auth.dispatchRefused.restore')).toBeNull();
		expect(screen.queryByText('manageInRing.setUpAgain')).toBeNull();
		fireEvent.press(screen.getByText('manageInRing.action'));
		expect(manageInRing).toHaveBeenCalledWith('pk:abc', 'dispatch', 'takeOver');
	});
});
