import React from 'react';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { usePreventRemove } from '@react-navigation/native';
import { act, fireEvent, render, screen, within } from '@testing-library/react-native';
import { err, ok } from '@synonymdev/result';
import RevokeGrantSheet from '../src/sheets/RevokeGrantSheet';
import { paykitEnrolledApps, revokeAuthorizedGrant, revokeDispatchEnrollments } from '../src/utils/pubky';
import { refreshAuthorizedGrants } from '../src/utils/authorizedGrants';
import reducer, {
	loadAuthorizedGrantsStarted,
	loadAuthorizedGrantsSucceeded,
	type AuthorizedGrantsEntry,
} from '../src/store/slices/authorizedGrantsSlice';
import type { GrantInfo } from '../src/types/pubky';
import { hideSheet } from '../src/sheets/sheetNavigation';
import { showToast } from '../src/utils/toast';

const mockNavigation = { isFocused: () => true, pop: jest.fn() };
const parent: GrantInfo = {
	grant_id: 'parent',
	client_id: 'suite',
	kind: 'parent',
	capabilities: '/pub/:rw',
	issued_at: 1,
	expires_at: 0,
};
const child: GrantInfo = {
	...parent,
	kind: 'child',
	grant_id: 'child',
	client_id: 'chat',
	parent_id: parent.grant_id,
};
const sibling = { ...child, grant_id: 'sibling', client_id: 'photos\u2029app' };
const direct: GrantInfo = { ...parent, kind: 'direct', grant_id: 'direct', client_id: 'independent' };
const grants = [parent, child, sibling, direct];

const request = { pubky: 'user', requestId: 1 };
const loaded = (sessionId = 'session', rows = grants) =>
	loadAuthorizedGrantsSucceeded({ ...request, sessionId, grants: rows });

jest.mock('@react-navigation/native', () => ({ usePreventRemove: jest.fn() }));
jest.mock('react-redux', () => jest.requireActual('../node_modules/react-redux/dist/cjs/index.js'));
jest.mock('immer', () => jest.requireActual('../node_modules/immer/dist/cjs/index.js'));
jest.mock('../src/store/slices/pubkysSlice.ts', () => {
	const { createAction } = require('@reduxjs/toolkit');
	return { removePubky: createAction('pubky/remove'), resetPubkys: createAction('pubky/reset') };
});
jest.mock('../src/navigation/hooks.ts', () => ({ useTypedNavigation: () => mockNavigation }));
jest.mock('../src/sheets/sheetNavigation.tsx', () => ({ hideSheet: jest.fn() }));
jest.mock('../src/utils/toast', () => ({ showToast: jest.fn() }));
jest.mock('../src/utils/authorizedGrants.ts', () => ({ refreshAuthorizedGrants: jest.fn() }));
jest.mock('../src/utils/pubky.ts', () => ({
	paykitEnrolledApps: jest.fn(),
	revokeAuthorizedGrant: jest.fn(),
	revokeDispatchEnrollments: jest.fn(),
}));
jest.mock('../src/i18n', () => ({ t: (key: string) => key }));
jest.mock('react-i18next', () => ({
	useTranslation: () => ({
		t: (key: string, options?: object) => (options ? key + ' ' + JSON.stringify(options) : key),
	}),
}));
jest.mock('../src/components/Sheet.tsx', () => require('react-native').View);
jest.mock('../src/components/Card.tsx', () => require('react-native').View);
jest.mock('../src/theme/components.ts', () => ({ ThemedView: require('react-native').View }));
jest.mock('../src/theme/typography.ts', () => {
	const { Text } = require('react-native');
	return { TextBaseB: Text, TextBaseM: Text, TextSmM: Text };
});
jest.mock('../src/icons/index.ts', () => ({ Key: () => null }));
jest.mock('../src/components/Button.tsx', () => {
	const ReactMock = require('react');
	const { Pressable, Text } = require('react-native');
	return ({ text, ...props }: { text: string }) =>
		ReactMock.createElement(Pressable, props, ReactMock.createElement(Text, null, text));
});

beforeEach(() => {
	jest.clearAllMocks();
	jest.mocked(revokeDispatchEnrollments).mockResolvedValue(ok(0));
	jest.mocked(paykitEnrolledApps).mockResolvedValue(ok([]));
});

const mountSheet = (grant = parent) => {
	const user: AuthorizedGrantsEntry = {
		sessionId: 'session',
		status: 'success',
		hasLoaded: true,
		count: grants.length,
		grants,
		requestId: 1,
	};
	const store = configureStore({
		reducer: { authorizedGrants: reducer },
		preloadedState: { authorizedGrants: { byPubky: { user } } },
	});
	render(
		<Provider store={store}>
			<RevokeGrantSheet
				route={{ params: { pubky: 'user', sessionId: 'session', grant } } as never}
				navigation={mockNavigation as never}
			/>
		</Provider>,
	);
	return store;
};

const renderSheet = async (grant = parent) => {
	const store = mountSheet(grant);
	// Let the Paykit check settle: confirming waits for it.
	await act(async () => undefined);
	return store;
};

it.each([
	{ grant: parent, message: 'grants.revokeParent', remaining: [direct] },
	{ grant: child, message: 'grants.revokeChild', remaining: [parent, sibling, direct] },
	{ grant: direct, message: 'grants.revokeConfirm', remaining: [parent, child, sibling] },
])(
	'revokes only the affected grants for a $grant.kind',
	async ({ grant, message, remaining }) => {
		jest.mocked(revokeAuthorizedGrant).mockResolvedValueOnce(ok('revoked'));
		const store = await renderSheet({ ...grant, client_id: 'suite\u202e.id' });
		expect(screen.getByText(message)).toBeVisible();
		expect(screen.getByText('suite\\u{202E}.id')).toBeVisible();
		expect(screen.getByText('grants.keysAfterRevoke')).toBeVisible();
		await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
		expect(revokeAuthorizedGrant).toHaveBeenCalledWith({
			pubky: 'user',
			sessionId: 'session',
			grantId: grant.grant_id,
			isCurrent: expect.any(Function),
		});
		// A list response started before revocation must not restore the removed grants.
		act(() => {
			store.dispatch(loaded());
		});
		expect(store.getState().authorizedGrants.byPubky.user).toMatchObject({
			grants: remaining,
			count: remaining.length,
			requestId: undefined,
		});
		expect(refreshAuthorizedGrants).toHaveBeenCalledWith({
			pubky: 'user',
			dispatch: store.dispatch,
			forceReload: true,
		});
		expect(mockNavigation.pop).toHaveBeenCalledWith(2);
	},
	15_000,
);

it('shows affected children and keeps retry and cancel outside a long failure message', async () => {
	const message = 'x'.repeat(4096);
	jest.mocked(revokeAuthorizedGrant).mockResolvedValueOnce(err(message)).mockResolvedValueOnce(ok('revoked'));
	const store = await renderSheet();
	expect(screen.getByText('chat')).toBeVisible();
	expect(screen.getByText('photos\\u{2029}app')).toBeVisible();
	expect(screen.queryByText('independent')).toBeNull();

	fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton'));
	expect(usePreventRemove).toHaveBeenLastCalledWith(true, expect.any(Function));
	const content = within(screen.getByTestId('RevokeGrantScrollView'));
	expect(await content.findByRole('alert')).toHaveTextContent(message);
	expect(content.queryByText('common.retry')).toBeNull();
	expect(content.queryByText('common.cancel')).toBeNull();
	expect(usePreventRemove).toHaveBeenLastCalledWith(false, expect.any(Function));
	expect(store.getState().authorizedGrants.byPubky.user.grants).toEqual(grants);
	expect(hideSheet).not.toHaveBeenCalled();
	await act(async () => fireEvent.press(screen.getByText('common.retry')));
	expect(mockNavigation.pop).toHaveBeenCalledWith(2);
});

it.each([
	{ session: 'new-session', rows: [parent, { ...child, client_id: 'new' }] },
	{ session: 'session', rows: [direct] },
])(
	'blocks a cached revocation while loading and after the grant or session changes ($session)',
	async ({ session, rows }) => {
		const store = await renderSheet();
		act(() => {
			store.dispatch(loadAuthorizedGrantsStarted(request));
		});
		expect(screen.getByTestId('RevokeGrantConfirmButton')).toBeDisabled();
		act(() => {
			store.dispatch(loaded(session, rows));
		});
		expect(screen.queryByText('new')).toBeNull();
		expect(screen.getByTestId('RevokeGrantConfirmButton')).toBeDisabled();
		fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton'));
		expect(revokeAuthorizedGrant).not.toHaveBeenCalled();
		expect(screen.getByTestId('RevokeGrantCancelButton')).toBeEnabled();
	},
);

it.each(['session', 'new-session'])(
	'only applies a late success to the reviewed session (%s)',
	async session => {
		const store = await renderSheet();
		jest.mocked(revokeAuthorizedGrant).mockImplementationOnce(async () => {
			store.dispatch(loaded(session, [...grants]));
			return ok('revoked');
		});
		await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
		const sameSession = session === 'session';
		expect(store.getState().authorizedGrants.byPubky.user.grants).toEqual(sameSession ? [direct] : grants);
		expect(showToast).toHaveBeenCalledTimes(sameSession ? 1 : 0);
		expect(mockNavigation.pop).toHaveBeenCalledTimes(sameSession ? 1 : 0);
		expect(screen.getByTestId('RevokeGrantCancelButton')).toBeEnabled();
	},
);

it('revokes Paykit enrollments of the app and its children before its access, and warns first', async () => {
	const order: string[] = [];
	jest.mocked(paykitEnrolledApps).mockResolvedValue(ok(['chat']));
	jest.mocked(revokeDispatchEnrollments).mockImplementation(async ({ clientIds }) => {
		order.push(`paykit:${clientIds.join(',')}`);
		return ok(1);
	});
	jest.mocked(revokeAuthorizedGrant).mockImplementation(async () => {
		order.push('grant');
		return ok('revoked');
	});
	await renderSheet();
	expect(await screen.findByTestId('RevokeGrantPaykit')).toHaveTextContent('grants.revokePaykit');
	await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
	expect(order).toEqual(['paykit:suite,chat,photos\u2029app', 'grant']);
});

it('keeps the access when its Paykit enrollment could not be revoked', async () => {
	jest.mocked(revokeDispatchEnrollments).mockResolvedValueOnce(err('Dispatch unreachable'));
	await renderSheet(direct);
	expect(screen.queryByTestId('RevokeGrantPaykit')).toBeNull();
	await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
	expect(await screen.findByRole('alert')).toHaveTextContent('Dispatch unreachable');
	expect(revokeAuthorizedGrant).not.toHaveBeenCalled();
});

it('leaves Paykit to an app whose client ID another remaining grant uses', async () => {
	jest.mocked(revokeAuthorizedGrant).mockResolvedValueOnce(ok('revoked'));
	// `direct` stays, and reports the same client ID as the revoked child.
	await renderSheet({ ...child, client_id: 'independent' });
	await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
	expect(paykitEnrolledApps).toHaveBeenCalledWith('user', []);
	expect(revokeDispatchEnrollments).toHaveBeenCalledWith(expect.objectContaining({ clientIds: [] }));
});

it('warns and asks again when an app enrolled after the sheet checked', async () => {
	await renderSheet(direct);
	expect(screen.queryByTestId('RevokeGrantPaykit')).toBeNull();
	jest.mocked(paykitEnrolledApps).mockResolvedValue(ok(['independent']));
	await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
	expect(screen.getByTestId('RevokeGrantPaykit')).toHaveTextContent('grants.revokePaykit');
	expect(revokeDispatchEnrollments).not.toHaveBeenCalled();
	expect(revokeAuthorizedGrant).not.toHaveBeenCalled();
	jest.mocked(revokeAuthorizedGrant).mockResolvedValueOnce(ok('revoked'));
	await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
	expect(revokeDispatchEnrollments).toHaveBeenCalledTimes(1);
});

it('keeps confirm disabled until the Paykit check is done', async () => {
	let settle: (value: Awaited<ReturnType<typeof paykitEnrolledApps>>) => void = () => undefined;
	jest.mocked(paykitEnrolledApps).mockReturnValueOnce(new Promise(resolve => (settle = resolve)));
	mountSheet(direct);
	expect(screen.getByTestId('RevokeGrantConfirmButton')).toBeDisabled();
	await act(async () => settle(ok(['example.app'])));
	expect(screen.getByTestId('RevokeGrantConfirmButton')).toBeEnabled();
	expect(screen.getByTestId('RevokeGrantPaykit')).toBeTruthy();
});

it('warns about Paykit when it cannot tell whether the app is enrolled', async () => {
	jest.mocked(paykitEnrolledApps).mockResolvedValueOnce(err('keychain locked'));
	await renderSheet(direct);
	expect(screen.getByTestId('RevokeGrantPaykit')).toHaveTextContent('grants.revokePaykit');
	expect(screen.getByTestId('RevokeGrantConfirmButton')).toBeEnabled();
});
