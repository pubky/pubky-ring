import React from 'react';
import { ThemeProvider } from 'styled-components/native';
import { fireEvent, render, screen } from '@testing-library/react-native';
import AuthorizedGrantList from '../src/components/PubkyDetail/AuthorizedGrantList';
import type { PubkyData } from '../src/navigation/types';
import reducer, {
	loadAuthorizedGrantsStarted,
	loadAuthorizedGrantsSucceeded,
	removeAuthorizedGrant,
	type AuthorizedGrantsState,
} from '../src/store/slices/authorizedGrantsSlice';
import { darkTheme } from '../src/theme';
import type { GrantInfo } from '../src/types/pubky';
import { refreshAuthorizedGrants } from '../src/utils/authorizedGrants';

let mockState: { authorizedGrants: AuthorizedGrantsState };
jest.mock('immer', () => jest.requireActual('../node_modules/immer/dist/cjs/index.js'));
jest.mock('react-redux', () => ({
	useDispatch: () => jest.fn(),
	useSelector: (selector: (state: unknown) => unknown) => selector(mockState),
}));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('../src/i18n', () => ({ __esModule: true, default: { t: (key: string) => key } }));
jest.mock('../src/icons', () => ({ ChevronRight: () => null, Key: () => null }));
jest.mock('../src/navigation/hooks', () => ({ useTypedNavigation: () => ({ navigate: jest.fn() }) }));
jest.mock('../src/hooks/useRefreshOnFocusAndForeground.ts', () => ({
	useRefreshOnFocusAndForeground: jest.fn(),
}));
jest.mock('../src/utils/authorizedGrants.ts', () => ({ refreshAuthorizedGrants: jest.fn() }));

const grant = {
	grant_id: 'grant-1',
	client_id: 'example.app',
	capabilities: '/pub/example.app/:rw',
	issued_at: 1,
	expires_at: 2,
} as unknown as GrantInfo;

const pubky = 'pk';
const incomplete = (grants: GrantInfo[]): AuthorizedGrantsState =>
	reducer(
		reducer(undefined, loadAuthorizedGrantsStarted({ pubky, requestId: 1 })),
		loadAuthorizedGrantsSucceeded({ pubky, requestId: 1, grants, sessionId: 's', error: 'not all' }),
	);
const show = (authorizedGrants: AuthorizedGrantsState): void => {
	mockState = { authorizedGrants };
	render(
		<ThemeProvider theme={darkTheme}>
			<AuthorizedGrantList pubkyData={{ pubky } as PubkyData} />
		</ThemeProvider>,
	);
};

it.each([[[grant]], [[]]])('lists %j, says that approvals are missing from it, and can try again', grants => {
	show(incomplete(grants));

	expect(screen.queryAllByTestId('AuthorizedGrantRow-grant-1')).toHaveLength(grants.length);
	expect(screen.getByText('not all')).toBeTruthy();
	fireEvent.press(screen.getByText('common.retry'));
	expect(refreshAuthorizedGrants).toHaveBeenCalledWith(expect.objectContaining({ pubky }));
});

it('keeps the rows it knows while it tries again, and shows that it loads when there are none', () => {
	const again = loadAuthorizedGrantsStarted({ pubky, requestId: 2 });
	show(reducer(incomplete([grant]), again));
	expect(screen.getByTestId('AuthorizedGrantRow-grant-1')).toBeTruthy();
	expect(screen.queryByText('grants.loading')).toBeNull();
	expect(screen.queryByText('not all')).toBeNull();

	show(reducer(incomplete([]), again));
	expect(screen.getByText('grants.loading')).toBeTruthy();
});

it('still says that approvals are missing when a revocation ended the next try', () => {
	const loading = reducer(
		incomplete([grant, { ...grant, grant_id: 'grant-2' }]),
		loadAuthorizedGrantsStarted({ pubky, requestId: 2 }),
	);
	show(reducer(loading, removeAuthorizedGrant({ pubky, grantId: 'grant-2' })));
	expect(screen.getByTestId('AuthorizedGrantRow-grant-1')).toBeTruthy();
	expect(screen.getByText('not all')).toBeTruthy();
	expect(screen.getByText('common.retry')).toBeTruthy();
});

it('shows that it loads after the last app it knew was revoked', () => {
	const none = reducer(incomplete([grant]), removeAuthorizedGrant({ pubky, grantId: 'grant-1' }));
	show(reducer(none, loadAuthorizedGrantsStarted({ pubky, requestId: 2 })));
	expect(screen.getByText('grants.loading')).toBeTruthy();
});
