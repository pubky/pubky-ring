import React from 'react';
import { act, fireEvent, render } from '@testing-library/react-native';
import { ok } from '@synonymdev/result';
import SelectPubky from '../src/screens/SelectPubky';
import { createConfirmAuthPayload } from '../src/utils/actions/authAction';
import { InputAction, parseInput } from '../src/utils/inputParser';
import type { ConfirmAuthPayload } from '../src/sheets/types';

const mockNavigate = jest.fn();

jest.mock('../src/components/Sheet.tsx', () => {
	const ReactMock = require('react');
	const { View } = require('react-native');

	return {
		__esModule: true,
		SheetScreen: ({ children }: { children?: React.ReactNode }) =>
			ReactMock.createElement(View, null, children),
	};
});

jest.mock('../src/components/Button.tsx', () => ({ __esModule: true, default: () => null }));

jest.mock('../src/components/PubkyCard.tsx', () => {
	const ReactMock = require('react');
	const { Text } = require('react-native');

	return {
		__esModule: true,
		default: ({ name }: { name?: string }) =>
			ReactMock.createElement(Text, { testID: 'PubkyCardName' }, name),
	};
});

jest.mock('@shopify/flash-list', () => {
	const ReactMock = require('react');
	const { View } = require('react-native');

	return {
		FlashList: ({
			data,
			renderItem,
		}: {
			data: Array<unknown>;
			renderItem: (info: { item: unknown; index: number }) => React.ReactElement;
		}) =>
			ReactMock.createElement(
				View,
				null,
				data.map((item, index) => renderItem({ item, index })),
			),
	};
});

jest.mock('../src/theme/typography.ts', () => ({ __esModule: true, TextBaseM: () => null }));

jest.mock('react-redux', () => ({
	__esModule: true,
	useDispatch: () => jest.fn(),
	useSelector: () => ({
		named: { name: 'Work', signedUp: true },
		unnamed: { name: '', signedUp: true },
	}),
}));

jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('@react-navigation/native', () => ({
	useNavigation: () => ({ navigate: mockNavigate, isFocused: () => true }),
}));
jest.mock('@synonymdev/react-native-toast', () => ({ showToast: jest.fn() }));
jest.mock('../src/sheets/sheetNavigation.tsx', () => ({ hideSheet: jest.fn() }));
jest.mock('../src/store/selectors/pubkySelectors.ts', () => ({ getAuthorizablePubkys: jest.fn() }));
jest.mock('../src/store/slices/pubkysSlice.ts', () => ({ setDeepLink: jest.fn() }));
jest.mock('../src/utils/inputParser', () => ({ InputAction: { Auth: 'auth' }, parseInput: jest.fn() }));
jest.mock('../src/utils/actions/authAction.ts', () => ({
	createConfirmAuthPayload: jest.fn(),
	canSkipAuthReview: jest.fn(),
}));
jest.mock('../src/utils/inputHandlerUtils.ts', () => ({ routeInputWithContext: jest.fn() }));

describe('SelectPubky', () => {
	it('shows each pubky by its name, with the placeholder for one without a name', () => {
		const { getAllByTestId } = render(
			<SelectPubky route={{ params: { deepLink: '', source: 'scan' } } as never} navigation={{} as never} />,
		);

		expect(getAllByTestId('PubkyCardName').map(name => name.props.children)).toEqual(['Work', 'pubky']);
	});

	it('keeps the latest identity selection when its delegation check finishes first', async () => {
		const authUrl = 'pubkyauth://parent_grant?request=holder';
		const relay = 'https://relay.example';
		jest.mocked(parseInput).mockResolvedValue({
			action: InputAction.Auth,
			data: {
				action: InputAction.Auth,
				rawUrl: authUrl,
				params: { kind: 'parent_grant', relay, caps: ['/pub/:rw'] },
			},
			source: 'deeplink',
			rawInput: authUrl,
		});
		const first: ConfirmAuthPayload = {
			pubky: 'named',
			authUrl,
			authDetails: {
				kind: 'parent_grant',
				relay,
				client_id: 'accounts.example',
				client_public_key: 'holder',
				ephemeral_public_key: 'recipient',
				capabilities: [{ path: '/pub/', permission: 'rw' }],
			},
		};
		const second = { ...first, pubky: 'unnamed' };
		let finishFirst!: (value: Awaited<ReturnType<typeof createConfirmAuthPayload>>) => void;
		jest
			.mocked(createConfirmAuthPayload)
			.mockReturnValueOnce(
				new Promise(resolve => {
					finishFirst = resolve;
				}),
			)
			.mockResolvedValueOnce(ok(second));
		const { getByTestId } = render(
			<SelectPubky
				route={{ params: { deepLink: authUrl, source: 'deeplink' } } as never}
				navigation={{} as never}
			/>,
		);
		await act(async () => {
			fireEvent.press(getByTestId('SelectPubkyRow-0'));
		});
		await act(async () => {
			fireEvent.press(getByTestId('SelectPubkyRow-1'));
		});
		expect(mockNavigate).toHaveBeenCalledWith('ConfirmAuth', second);
		await act(async () => finishFirst(ok(first)));
		expect(mockNavigate).toHaveBeenCalledTimes(1);
	});
});
