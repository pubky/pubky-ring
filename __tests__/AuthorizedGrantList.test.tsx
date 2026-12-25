import React from 'react';
import { ThemeProvider } from 'styled-components/native';
import { fireEvent, render, screen } from '@testing-library/react-native';
import AuthorizedGrantList from '../src/components/PubkyDetail/AuthorizedGrantList';
import type { PubkyData } from '../src/navigation/types';
import reducer, {
	loadAuthorizedGrantsFailed,
	loadAuthorizedGrantsStarted,
	loadAuthorizedGrantsSucceeded,
	removeAuthorizedGrant,
	type AuthorizedGrantsState,
} from '../src/store/slices/authorizedGrantsSlice';
import { darkTheme } from '../src/theme';
import type { GrantInfo } from '../src/types/pubky';
import { useRefreshOnFocusAndForeground } from '../src/hooks/useRefreshOnFocusAndForeground';
import { paykitOnlyGrant } from '../src/utils/grantOrder';
import { loadShownApps } from '../src/utils/manageInRing';

let mockState: { authorizedGrants: AuthorizedGrantsState };
const mockDispatch = jest.fn();
jest.mock('immer', () => jest.requireActual('../node_modules/immer/dist/cjs/index.js'));
jest.mock('react-redux', () => ({
	useDispatch: () => mockDispatch,
	useSelector: (selector: (state: unknown) => unknown) => selector(mockState),
}));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('../src/i18n', () => ({ __esModule: true, default: { t: (key: string) => key } }));
jest.mock('../src/icons', () => ({ ChevronRight: () => null, Key: () => null }));
jest.mock('../src/navigation/hooks', () => ({ useTypedNavigation: () => ({ navigate: jest.fn() }) }));
jest.mock('../src/hooks/useRefreshOnFocusAndForeground.ts', () => ({
	useRefreshOnFocusAndForeground: jest.fn(),
}));
jest.mock('../src/utils/manageInRing.ts', () => ({ loadShownApps: jest.fn(async () => undefined) }));

const grant = {
	grant_id: 'grant-1',
	client_id: 'example.app',
	capabilities: '/pub/example.app/:rw',
	issued_at: 1,
	expires_at: 2,
} as unknown as GrantInfo;

const pubky = 'pk';
const loaded = (grants: GrantInfo[], error?: string): AuthorizedGrantsState =>
	reducer(
		reducer(undefined, loadAuthorizedGrantsStarted({ pubky, requestId: 1 })),
		loadAuthorizedGrantsSucceeded({ pubky, requestId: 1, grants, sessionId: 's', error }),
	);
const incomplete = (grants: GrantInfo[]): AuthorizedGrantsState => loaded(grants, 'not all');
const failed = (state: AuthorizedGrantsState, enrolled: string[] = []): AuthorizedGrantsState =>
	reducer(
		reducer(state, loadAuthorizedGrantsStarted({ pubky, requestId: 2 })),
		loadAuthorizedGrantsFailed({ pubky, requestId: 2, error: 'offline', enrolled }),
	);
const show = (authorizedGrants: AuthorizedGrantsState, signedUp = true): void => {
	mockState = { authorizedGrants };
	render(
		<ThemeProvider theme={darkTheme}>
			<AuthorizedGrantList pubkyData={{ pubky, signedUp } as PubkyData} />
		</ThemeProvider>,
	);
};

beforeEach(() => jest.mocked(loadShownApps).mockClear());

it.each([[[grant]], [[]]])('lists %j, says that approvals are missing from it, and can try again', grants => {
	show(incomplete(grants));

	expect(screen.queryAllByTestId('AuthorizedGrantRow-grant-1')).toHaveLength(grants.length);
	expect(screen.getByText('not all')).toBeTruthy();
	fireEvent.press(screen.getByText('common.retry'));
	expect(loadShownApps).toHaveBeenLastCalledWith(pubky, mockDispatch);
	expect(loadShownApps).toHaveBeenCalledTimes(1);
	// So does opening the list, or coming back to it.
	jest.mocked(useRefreshOnFocusAndForeground).mock.lastCall![0]();
	expect(loadShownApps).toHaveBeenCalledTimes(2);
});

it('keeps the rows it knows and says that some are missing while it tries again', () => {
	const again = loadAuthorizedGrantsStarted({ pubky, requestId: 2 });
	show(reducer(incomplete([grant]), again));
	expect(screen.getByTestId('AuthorizedGrantRow-grant-1')).toBeTruthy();
	expect(screen.queryByText('grants.loading')).toBeNull();
	expect(screen.getByText('not all')).toBeTruthy();

	show(reducer(incomplete([]), again));
	expect(screen.getByText('grants.loading')).toBeTruthy();
	expect(screen.queryByText('not all')).toBeNull();
});

it('cuts off what an app wrote, but none of the texts of Ring', () => {
	const child = { ...grant, grant_id: 'grant-2', kind: 'child', parent_id: 'grant-1' } as unknown as GrantInfo;
	show(loaded([{ ...grant, kind: 'parent' } as GrantInfo, child, paykitOnlyGrant('shop.example')]));
	const lines = (text: string): number | undefined => screen.getByText(text).props.numberOfLines;
	expect(lines('grants.appSuite')).toBeUndefined();
	expect(lines('grants.paykitOnly')).toBeUndefined();
	expect(lines(grant.capabilities)).toBe(2);
});

it('says no longer that the list failed while it loads again', () => {
	const state = failed(loaded([grant]));
	show(state);
	expect(screen.getByText('offline')).toBeTruthy();
	show(reducer(state, loadAuthorizedGrantsStarted({ pubky, requestId: 3 })));
	expect(screen.queryByText('offline')).toBeNull();
});

it('names the apps approved for Paykit here when the Homeserver cannot list any', () => {
	show(failed(loaded([grant]), ['shop.example']));
	expect(screen.queryByTestId('AuthorizedGrantRow-grant-1')).toBeNull();
	expect(screen.getByText('shop.example')).toBeTruthy();
	// Whether it is signed in, too, is what Ring can't tell.
	expect(screen.getByText('grants.authorized')).toBeTruthy();
	expect(screen.queryByText('grants.paykitOnly')).toBeNull();
	expect(screen.getByText('offline')).toBeTruthy();
	expect(screen.getByText('common.retry')).toBeTruthy();
});

it('keeps naming them until the Homeserver answers the next try', () => {
	const state = failed(loaded([grant]), ['shop.example']);
	show(reducer(state, loadAuthorizedGrantsStarted({ pubky, requestId: 3 })));
	expect(screen.getByText('shop.example')).toBeTruthy();
	expect(screen.getByText('grants.loading')).toBeTruthy();
	expect(screen.queryByTestId('AuthorizedGrantRow-grant-1')).toBeNull();
	// Nor how many it had listed.
	expect(screen.queryByText('1')).toBeNull();
});

describe('after Ring signed out of the Homeserver', () => {
	it('names the apps that are still approved for Paykit here, and what to do to manage them', () => {
		const state = failed(loaded([grant]), ['shop.example']);
		for (const shown of [state, reducer(state, loadAuthorizedGrantsStarted({ pubky, requestId: 3 }))]) {
			show(shown, false);
			expect(screen.getByText('shop.example')).toBeTruthy();
			expect(screen.getByText('homeservers.signInRequired')).toBeTruthy();
			expect(screen.queryByTestId('AuthorizedGrantRow-grant-1')).toBeNull();
			expect(screen.queryByText('common.retry')).toBeNull();
			expect(screen.queryByText('grants.loading')).toBeNull();
		}
	});

	it('shows nothing without one, as before', () => {
		const loading = reducer(undefined, loadAuthorizedGrantsStarted({ pubky, requestId: 1 }));
		for (const state of [loading, loaded([grant]), failed(loaded([grant]))]) {
			show(state, false);
			expect(screen.queryByText('grants.title')).toBeNull();
		}
	});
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
