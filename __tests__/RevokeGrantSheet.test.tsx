import React from 'react';
import { configureStore } from '@reduxjs/toolkit';
import { Provider } from 'react-redux';
import { act, fireEvent, render, screen, within } from '@testing-library/react-native';
import { err, ok } from '@synonymdev/result';
import RevokeGrantSheet from '../src/sheets/RevokeGrantSheet';
import {
	listAuthorizedGrants,
	paykitEnrolledApps,
	revokeAuthorizedGrant,
	revokeDispatchEnrollments,
	type PaykitRevocation,
} from '../src/utils/pubky';
import { refreshAuthorizedGrants } from '../src/utils/authorizedGrants';
import {
	holdMessages,
	knownDispatchApps,
	knowsAllApps,
	leftAtDispatch,
	noteOutdatedTold,
	signedDispatchApps,
} from '../src/utils/dispatch';
import reducer, {
	loadAuthorizedGrantsStarted,
	loadAuthorizedGrantsSucceeded,
	removeAuthorizedGrant,
	type AuthorizedGrantsEntry,
} from '../src/store/slices/authorizedGrantsSlice';
import type { DispatchNotice, GrantInfo } from '../src/types/pubky';
import { readDispatchRecord } from '../src/utils/dispatchRecord';
import { paykitOnlyGrant } from '../src/utils/grantOrder';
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
// An app of the suite that also has its own access.
const own = (app: GrantInfo): GrantInfo => ({ ...direct, grant_id: `${app.grant_id}-own`, client_id: app.client_id });

const request = { pubky: 'user', requestId: 1 };
const loaded = (sessionId = 'session', rows = grants) =>
	loadAuthorizedGrantsSucceeded({ ...request, sessionId, grants: rows });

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
const mockRelease = jest.fn();
jest.mock('../src/utils/dispatch.ts', () => ({
	holdMessages: jest.fn(() => mockRelease),
	knownDispatchApps: jest.fn(),
	knowsAllApps: jest.fn(),
	leftAtDispatch: jest.fn(),
	noteOutdatedTold: jest.fn(),
	signedDispatchApps: jest.fn(),
}));
jest.mock('../src/utils/pubky.ts', () => ({
	listAuthorizedGrants: jest.fn(),
	paykitEnrolledApps: jest.fn(),
	revokeAuthorizedGrant: jest.fn(),
	revokeDispatchEnrollments: jest.fn(),
}));
// What the real `leftAtDispatch` reads.
jest.mock('../src/utils/dispatchRecord.ts', () => ({ readDispatchRecord: jest.fn() }));
jest.mock('../src/utils/keychain.ts', () => ({ readKeychainEntry: async () => ({ status: 'not_found' }) }));
jest.mock('../src/utils/sharedPubky.ts', () => ({
	listBitkitApps: async () => [],
	listBitkitSignerIds: async () => [],
}));
jest.mock('../src/utils/store-helpers.ts', () => ({ getPubkyDataFromStore: () => ({}) }));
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
	jest.mocked(revokeDispatchEnrollments).mockResolvedValue(ok('done'));
	jest.mocked(paykitEnrolledApps).mockResolvedValue(ok([]));
	jest.mocked(knownDispatchApps).mockImplementation(async ids => ids);
	jest.mocked(leftAtDispatch).mockResolvedValue(undefined);
	jest.mocked(signedDispatchApps).mockImplementation(async ids => ids);
	jest.mocked(knowsAllApps).mockResolvedValue(true);
	jest.mocked(listAuthorizedGrants).mockResolvedValue(ok({ grants, sessionId: 'session' }));
});

const serverLists = (rows: GrantInfo[]): void => {
	jest.mocked(listAuthorizedGrants).mockResolvedValue(ok({ grants: rows, sessionId: 'session' }));
};
const press = async (): Promise<void> => {
	await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
};
const revokedIds = (): string[] =>
	jest.mocked(revokeAuthorizedGrant).mock.calls.map(([{ grantId }]) => grantId);
const left = (store: ReturnType<typeof mountSheet>): string[] =>
	store.getState().authorizedGrants.byPubky.user.grants.map(item => item.grant_id);

type PubkyState = { pubkys: Record<string, { dispatchNotice?: DispatchNotice }> };
const noteNotice = (dispatchNotice?: DispatchNotice) => ({ type: 'notice', dispatchNotice });
const pubkyReducer = (state: PubkyState = { pubkys: {} }, action: { type: string }): PubkyState =>
	action.type === 'notice' ? { pubkys: { user: action as ReturnType<typeof noteNotice> } } : state;

const mountSheet = (grant = parent, rows = grants) => {
	const user: AuthorizedGrantsEntry = {
		sessionId: 'session',
		status: 'success',
		hasLoaded: true,
		count: rows.length,
		grants: rows,
		requestId: 1,
	};
	const store = configureStore({
		reducer: { authorizedGrants: reducer, pubky: pubkyReducer },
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

const renderSheet = async (grant = parent, rows = grants) => {
	const store = mountSheet(grant, rows);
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
	jest.mocked(revokeDispatchEnrollments).mockResolvedValueOnce(err(message));
	jest.mocked(revokeAuthorizedGrant).mockResolvedValueOnce(ok('revoked'));
	const store = await renderSheet();
	expect(screen.getByText('chat')).toBeVisible();
	expect(screen.getByText('photos\\u{2029}app')).toBeVisible();
	expect(screen.queryByText('independent')).toBeNull();

	fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton'));
	const content = within(screen.getByTestId('RevokeGrantScrollView'));
	expect(await content.findByRole('alert')).toHaveTextContent(message);
	expect(content.queryByText('common.retry')).toBeNull();
	expect(content.queryByText('common.cancel')).toBeNull();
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
		return ok('done');
	});
	jest.mocked(revokeAuthorizedGrant).mockImplementation(async () => {
		order.push('grant');
		return ok('revoked');
	});
	await renderSheet();
	expect(await screen.findByTestId('RevokeGrantPaykit')).toHaveTextContent(/^grants\.revokePaykit \{/);
	await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
	// Only the apps found enrolled, as the warning showed them.
	expect(order).toEqual(['paykit:chat', 'grant']);
});

describe('an app that connected again', () => {
	const again = (grant_id: string, issued_at: number): GrantInfo => ({
		...direct,
		grant_id,
		issued_at,
		client_id: 'shop.example',
		capabilities: '/pub/pubky-dispatch/v1/apps/k3f9mq7x2bta8hncw1ygzdjr6e.json:rw',
	});
	const [newest, old] = [again('newest', 3), again('old', 2)];
	const rows = [newest, old, direct];
	beforeEach(() => {
		jest.mocked(listAuthorizedGrants).mockResolvedValue(ok({ grants: rows, sessionId: 'session' }));
		jest.mocked(paykitEnrolledApps).mockImplementation(async (_, clientIds) => ok(clientIds));
	});

	it('loses Paykit and every grant of its row', async () => {
		jest.mocked(revokeAuthorizedGrant).mockResolvedValue(ok('revoked'));
		const store = await renderSheet(newest, rows);
		await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
		expect(jest.mocked(revokeDispatchEnrollments).mock.calls[0][0].clientIds).toEqual(['shop.example']);
		expect(revokedIds()).toEqual(['old', 'newest']);
		expect(left(store)).toEqual(['direct']);
		expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
	});

	it('goes on when the list loads again between its grants', async () => {
		const store = await renderSheet(newest, rows);
		jest.mocked(revokeAuthorizedGrant).mockImplementation(async ({ grantId, isCurrent }) => {
			if (!isCurrent()) return err('changed');
			if (grantId === 'old') {
				store.dispatch(loadAuthorizedGrantsStarted(request));
				store.dispatch(loaded('session', [newest, direct]));
			}
			return ok('revoked');
		});
		await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
		expect(revokedIds()).toEqual(['old', 'newest']);
		expect(left(store)).toEqual(['direct']);
	});

	it('goes on with the grants that are left when one could not be revoked', async () => {
		jest.mocked(revokeAuthorizedGrant)
			.mockResolvedValueOnce(ok('revoked'))
			.mockResolvedValueOnce(err('offline'))
			.mockResolvedValueOnce(ok('revoked'));
		const store = await renderSheet(newest, rows);
		await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
		expect(screen.getByText('grants.revokeFailed. grants.revokeTryAgain')).toBeVisible();
		expect(left(store)).toEqual(['newest', 'direct']);
		jest.mocked(listAuthorizedGrants).mockResolvedValue(
			ok({ grants: [newest, direct], sessionId: 'session' }),
		);
		await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
		expect(revokedIds()).toEqual(['old', 'newest', 'newest']);
		expect(left(store)).toEqual(['direct']);
	});

	it('offers Retry when one could not be revoked while the list was loading again', async () => {
		const store = await renderSheet(newest, rows);
		jest.mocked(revokeAuthorizedGrant)
			.mockImplementationOnce(async () => {
				store.dispatch(loadAuthorizedGrantsStarted({ pubky: 'user', requestId: 2 }));
				return ok('revoked');
			})
			.mockResolvedValueOnce(err('offline'))
			.mockResolvedValueOnce(ok('revoked'));
		await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
		expect(screen.getByText('grants.revokeFailed. grants.revokeTryAgain')).toBeVisible();
		// The answer to a request from before the revocation still changes nothing.
		act(() => {
			store.dispatch(
				loadAuthorizedGrantsSucceeded({ pubky: 'user', requestId: 2, sessionId: 'session', grants: rows }),
			);
		});
		expect(left(store)).toEqual(['newest', 'direct']);
		jest.mocked(listAuthorizedGrants).mockResolvedValue(
			ok({ grants: [newest, direct], sessionId: 'session' }),
		);
		await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
		expect(revokedIds()).toEqual(['old', 'newest', 'newest']);
		expect(left(store)).toEqual(['direct']);
	});
});

describe('an app with several rows', () => {
	const app = 'wallet.example';
	const access = (grant_id: string, capabilities: string, client_id = app): GrantInfo => ({
		...direct,
		grant_id,
		client_id,
		capabilities,
	});
	const record = (appId: string): string => `/pub/pubky-dispatch/v1/apps/${appId}.json:rw`;
	const approved = access('approved', record('k3f9mq7x2bta8hncw1ygzdjr6e'));
	const signedIn = access('signed-in', '/pub/:rw,/priv/:rw');
	const others = ['wallet.example.org', 'wallet.exampl', 'Wallet.example', 'staging.wallet.example'].map(id =>
		access(id, signedIn.capabilities, id),
	);
	const rows = [approved, signedIn, ...others];
	const otherIds = others.map(item => item.grant_id);
	beforeEach(() => {
		serverLists(rows);
		jest.mocked(paykitEnrolledApps).mockImplementation(async (_, ids) => ok(ids.filter(id => id === app)));
	});

	it.each([
		['approved', approved, ['signed-in', 'approved']],
		['signed-in', signedIn, ['approved', 'signed-in']],
	])('loses all of them with one tap on the %s one, and nothing else goes', async (_, row, ids) => {
		const order: string[] = [];
		jest.mocked(revokeDispatchEnrollments).mockImplementation(async ({ clientIds }) => {
			order.push(...clientIds);
			return ok('done');
		});
		jest.mocked(revokeAuthorizedGrant).mockImplementation(async ({ grantId }) => {
			order.push(grantId);
			return ok('revoked');
		});
		const store = await renderSheet(row, rows);
		const second = { pubky: 'second', requestId: 1 };
		act(() => {
			store.dispatch(loadAuthorizedGrantsStarted(second));
			store.dispatch(loadAuthorizedGrantsSucceeded({ ...second, sessionId: 'other-session', grants: rows }));
		});
		await press();
		expect(order).toEqual([app, ...ids]);
		expect(left(store)).toEqual(otherIds);
		// Its access to another pubky stays.
		expect(store.getState().authorizedGrants.byPubky.second.grants).toEqual(rows);
		for (const [{ pubky }] of jest.mocked(revokeAuthorizedGrant).mock.calls) expect(pubky).toBe('user');
		expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
	});

	it('loses the access of two phones, each with its own App ID, with one tap', async () => {
		const second = access('second-phone', record('w1ygzdjr6ek3f9mq7x2bta8hnc'));
		serverLists([second, ...rows]);
		jest.mocked(revokeAuthorizedGrant).mockResolvedValue(ok('revoked'));
		const store = await renderSheet(approved, [second, ...rows]);
		await press();
		// By its client ID the Dispatch ends every App ID of the app.
		expect(revokeDispatchEnrollments).toHaveBeenCalledTimes(1);
		expect(revokeDispatchEnrollments).toHaveBeenCalledWith(expect.objectContaining({ clientIds: [app] }));
		expect(revokedIds()).toEqual(['second-phone', 'signed-in', 'approved']);
		expect(left(store)).toEqual(otherIds);
	});

	it('loses also what the list on the screen did not have, without being asked again', async () => {
		serverLists([...rows, access('newer', '/pub/:r'), access('newcomer', '/pub/:rw', 'newcomer')]);
		jest.mocked(revokeAuthorizedGrant).mockResolvedValue(ok('revoked'));
		const store = await renderSheet(signedIn, [signedIn, ...others]);
		await press();
		expect(revokedIds()).toEqual(['approved', 'newer', 'signed-in']);
		expect(left(store)).toEqual(otherIds);
		expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
		// What Ring can tell of its permissions goes by the same grants.
		const withNewer = expect.arrayContaining([expect.objectContaining({ grant_id: 'newer' })]);
		expect(knownDispatchApps).toHaveBeenCalledWith(expect.any(Array), 'user', withNewer);
	});

	it.each([
		['during the prompt and until the Dispatch took it', [...rows, access('own', '/pub/:rw')], []],
		['while its other grants went', rows, [access('own', '/pub/:rw')]],
	])('loses also what it gave itself %s', async (_, once, later) => {
		jest.mocked(revokeDispatchEnrollments).mockImplementation(async () => {
			serverLists(once);
			return ok('done');
		});
		jest.mocked(revokeAuthorizedGrant).mockImplementation(async ({ grantId }) => {
			if (grantId === 'approved') serverLists([signedIn, ...once.slice(rows.length), ...later, ...others]);
			if (grantId === 'own') serverLists([signedIn, ...others]);
			return ok('revoked');
		});
		const store = await renderSheet(signedIn, rows);
		await press();
		expect(revokedIds()).toEqual(['approved', 'own', 'signed-in']);
		expect(left(store)).toEqual(otherIds);
		expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
	});

	it('loses what it gave itself also when its only row went meanwhile', async () => {
		const unused = paykitOnlyGrant(app);
		serverLists(others);
		const store = await renderSheet(unused, [unused, ...others]);
		jest.mocked(revokeDispatchEnrollments).mockImplementation(async () => {
			serverLists([access('own', '/pub/:rw'), ...others]);
			act(() => {
				store.dispatch(removeAuthorizedGrant({ pubky: 'user', grantId: unused.grant_id }));
			});
			return ok('done');
		});
		jest.mocked(revokeAuthorizedGrant).mockImplementation(async ({ isCurrent }) => {
			serverLists(others);
			return isCurrent() ? ok('revoked') : err('changed');
		});
		await press();
		expect(revokedIds()).toEqual(['own']);
		expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
	});

	it('is not said to be out when Ring cannot look for that, and goes with a second tap', async () => {
		jest.mocked(revokeAuthorizedGrant).mockImplementation(async () => {
			jest.mocked(listAuthorizedGrants).mockResolvedValue(err('offline'));
			return ok('revoked');
		});
		const store = await renderSheet(signedIn, rows);
		await press();
		expect(screen.getByRole('alert')).toHaveTextContent('grants.revokeFailed. grants.revokeTryAgain');
		expect(left(store)).toEqual(['signed-in', ...otherIds]);
		expect(showToast).not.toHaveBeenCalled();
		serverLists([signedIn, ...others]);
		jest.mocked(revokeAuthorizedGrant).mockResolvedValue(ok('revoked'));
		await press();
		expect(revokedIds()).toEqual(['approved', 'signed-in']);
		expect(left(store)).toEqual(otherIds);
	});

	it('is left to the user when it signs itself in again each time', async () => {
		let count = 0;
		jest.mocked(revokeAuthorizedGrant).mockImplementation(async () => {
			serverLists([signedIn, access(`own-${++count}`, '/pub/:rw'), ...others]);
			return ok('revoked');
		});
		const store = await renderSheet(signedIn, rows);
		await press();
		expect(revokedIds()).toEqual(['approved', 'own-1', 'own-2']);
		expect(screen.getByRole('alert')).toHaveTextContent('grants.listChanged');
		expect(left(store)).toEqual(['signed-in', ...otherIds]);
		expect(refreshAuthorizedGrants).toHaveBeenCalledWith(expect.objectContaining({ forceReload: true }));
	});

	it('loses the rest with a second tap when a failure stopped the first', async () => {
		const newer = access('newer', '/pub/:r');
		serverLists([...rows, newer]);
		jest.mocked(revokeAuthorizedGrant)
			.mockResolvedValueOnce(ok('revoked'))
			.mockResolvedValueOnce(err('offline'))
			.mockResolvedValue(ok('revoked'));
		const store = await renderSheet(signedIn, rows);
		await press();
		expect(screen.getByRole('alert')).toHaveTextContent('grants.revokeFailed. grants.revokeTryAgain');
		expect(left(store)).toEqual(['signed-in', ...otherIds]);
		expect(showToast).not.toHaveBeenCalled();
		serverLists([signedIn, newer, ...others]);
		await press();
		expect(revokedIds()).toEqual(['approved', 'newer', 'newer', 'signed-in']);
		expect(left(store)).toEqual(otherIds);
	});

	it('loses its access to the data all the same when the row stood only for its approval', async () => {
		const unused = paykitOnlyGrant(app);
		serverLists([signedIn, ...others]);
		jest.mocked(revokeDispatchEnrollments).mockResolvedValue(ok('later'));
		jest.mocked(revokeAuthorizedGrant).mockResolvedValue(ok('revoked'));
		await renderSheet(unused, [unused, ...others]);
		await press();
		expect(revokedIds()).toEqual(['signed-in']);
		expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ description: 'grants.revokeLater' }));
	});

	it('loses its own access with what it has from a suite', async () => {
		const rowsOfChat = [...grants, own(child)];
		serverLists(rowsOfChat);
		jest.mocked(revokeAuthorizedGrant).mockResolvedValue(ok('revoked'));
		const store = await renderSheet(own(child), rowsOfChat);
		await press();
		expect(revokedIds()).toEqual(['child', 'child-own']);
		expect(left(store)).toEqual(['parent', 'sibling', 'direct']);
	});

	it('is asked about again when a suite with other apps would go, too', async () => {
		serverLists([...rows, { ...parent, client_id: app }, child]);
		await renderSheet(signedIn, rows);
		await press();
		expect(screen.getByRole('alert')).toHaveTextContent('grants.listChanged');
		expect(revokeDispatchEnrollments).not.toHaveBeenCalled();
		expect(revokeAuthorizedGrant).not.toHaveBeenCalled();
		expect(refreshAuthorizedGrants).toHaveBeenCalledWith(expect.objectContaining({ forceReload: true }));
	});
});

describe('several suites with the same client ID', () => {
	const second = { ...parent, grant_id: 'second-suite' };
	const wallet = { ...child, grant_id: 'wallet', client_id: 'wallet', parent_id: second.grant_id };
	const all = [...grants, second, wallet];
	const tellsApps = (): string[] => [child, sibling, wallet].flatMap(({ client_id }) =>
		screen.queryByText(client_id.replace('\u2029', '\\u{2029}')) ? [client_id] : [],
	);

	it.each([
		['a suite that the sheet did not show', all, all],
		['an app that the suite got since', [...grants, { ...wallet, parent_id: parent.grant_id }], undefined],
	])('ends only after the user saw it: %s', async (_, listed, again) => {
		serverLists(listed);
		jest.mocked(revokeAuthorizedGrant).mockResolvedValue(ok('revoked'));
		const store = await renderSheet(parent, grants);
		expect(tellsApps()).toEqual([child.client_id, sibling.client_id]);
		await press();
		expect(screen.getByRole('alert')).toHaveTextContent('grants.listChanged');
		expect(revokeDispatchEnrollments).not.toHaveBeenCalled();
		expect(revokeAuthorizedGrant).not.toHaveBeenCalled();
		expect(refreshAuthorizedGrants).toHaveBeenCalledWith(expect.objectContaining({ forceReload: true }));

		// The list loads again, and the user goes on.
		await act(async () => {
			store.dispatch(loadAuthorizedGrantsStarted({ ...request, requestId: 2 }));
			store.dispatch(
				loadAuthorizedGrantsSucceeded({ ...request, requestId: 2, sessionId: 'session', grants: listed }),
			);
		});
		expect(tellsApps()).toEqual([child.client_id, sibling.client_id, wallet.client_id]);
		await press();
		expect(revokedIds()).toEqual(again ? [second.grant_id, parent.grant_id] : [parent.grant_id]);
		expect(left(store)).toEqual([direct.grant_id]);
	});

	it('go together when the sheet showed both', async () => {
		serverLists(all);
		jest.mocked(revokeAuthorizedGrant).mockResolvedValue(ok('revoked'));
		const store = await renderSheet(parent, all);
		expect(tellsApps()).toHaveLength(3);
		await press();
		expect(revokedIds()).toEqual([second.grant_id, parent.grant_id]);
		expect(left(store)).toEqual([direct.grant_id]);
	});

	it('are asked about also when one turns up only after the Dispatch took the revocation', async () => {
		serverLists(grants);
		jest.mocked(paykitEnrolledApps).mockResolvedValue(ok(['suite']));
		jest.mocked(revokeDispatchEnrollments).mockImplementation(async () => {
			serverLists(all);
			return ok('done');
		});
		await renderSheet(parent, grants);
		await press();
		expect(screen.getByRole('alert')).toHaveTextContent('grants.listChanged');
		expect(revokeAuthorizedGrant).not.toHaveBeenCalled();
	});
});

describe('says that the access ends on all devices', () => {
	it.each([
		['an app', direct, true],
		['an app of a suite, which can let it in again', child, false],
		['an app that never used its approval', paykitOnlyGrant('shop.example'), true],
		['a suite, which has its own text', parent, false],
	])('of %s', async (_, grant, isSaid) => {
		await renderSheet(grant, [...new Set([...grants, grant])]);
		expect(!!screen.queryByText('grants.revokeEverywhere')).toBe(isSaid);
	});

	it('not while Ring does not manage the pubky, or knows an app only by its App ID', async () => {
		jest.mocked(knowsAllApps).mockResolvedValue(false);
		await renderSheet(direct);
		expect(knowsAllApps).toHaveBeenCalledWith('user');
		expect(screen.queryByText('grants.revokeEverywhere')).toBeNull();
		expect(screen.getByText('grants.revokeConfirm')).toBeVisible();
	});

	it('not of an app that also has access from a suite, although its row does not say so', async () => {
		await renderSheet(own(child), [...grants, own(child)]);
		expect(screen.queryByText('grants.revokeEverywhere')).toBeNull();
		expect(screen.getByText('grants.revokeConfirm')).toBeVisible();
	});

	it('not of the access from the suite alone when the app has its own, too', async () => {
		await renderSheet(child, [...grants, own(child)]);
		expect(screen.queryByText('grants.revokeChild')).toBeNull();
		expect(screen.getByText('grants.revokeConfirm')).toBeVisible();
	});

	it('no longer once a run finds that another one manages the pubky, and again when Ring does', async () => {
		const store = await renderSheet(direct);
		const note = (notice?: DispatchNotice): Promise<void> =>
			act(async () => {
				store.dispatch(noteNotice(notice));
			});
		expect(screen.getByText('grants.revokeEverywhere')).toBeVisible();
		jest.mocked(knowsAllApps).mockResolvedValue(false);
		await note('other');
		expect(screen.queryByText('grants.revokeEverywhere')).toBeNull();
		await note();
		expect(screen.queryByText('grants.revokeEverywhere')).toBeNull();
		jest.mocked(knowsAllApps).mockResolvedValue(true);
		await note('retry');
		expect(screen.queryByText('grants.revokeEverywhere')).toBeNull();
		await note();
		expect(screen.getByText('grants.revokeEverywhere')).toBeVisible();
		// Not on what Ring knew before that either, while it asks again.
		const known = Promise.withResolvers<boolean>();
		jest.mocked(knowsAllApps).mockReturnValue(known.promise);
		await note('other');
		await note();
		expect(screen.queryByText('grants.revokeEverywhere')).toBeNull();
		await act(async () => known.resolve(true));
		expect(screen.getByText('grants.revokeEverywhere')).toBeVisible();
	});

	it('not while Ring cannot tell all permissions of the app', async () => {
		jest.mocked(paykitEnrolledApps).mockResolvedValue(err('keychain locked'));
		await renderSheet(direct);
		expect(screen.getByTestId('RevokeGrantPaykitUnknown')).toBeTruthy();
		expect(screen.queryByText('grants.revokeEverywhere')).toBeNull();
	});

	it('without holding up the confirmation', async () => {
		const known = Promise.withResolvers<boolean>();
		jest.mocked(knowsAllApps).mockReturnValue(known.promise);
		await renderSheet(direct);
		expect(screen.getByTestId('RevokeGrantConfirmButton')).toBeEnabled();
		expect(screen.queryByText('grants.revokeEverywhere')).toBeNull();
		await act(async () => known.resolve(true));
		expect(screen.getByText('grants.revokeEverywhere')).toBeVisible();
	});
});

it('leaves an app of a revoked suite the access that it has of its own', async () => {
	const rows = [...grants, own(child)];
	serverLists(rows);
	jest.mocked(paykitEnrolledApps).mockImplementation(async (_, ids) => ok(ids));
	jest.mocked(revokeAuthorizedGrant).mockResolvedValue(ok('revoked'));
	const store = await renderSheet(parent, rows);
	expect(screen.getByTestId('RevokeGrantPaykitShared')).toHaveTextContent(
		'grants.revokePaykitShared {"apps":"chat"}',
	);
	await press();
	expect(revokeDispatchEnrollments).toHaveBeenCalledWith(
		expect.objectContaining({ clientIds: ['suite', 'photos\u2029app'] }),
	);
	expect(revokedIds()).toEqual(['parent']);
	expect(left(store)).toEqual(['direct', 'child-own']);
	// An app that keeps Paykit by a grant of its own doesn't make this less than revoked.
	expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'grants.revoked' }));
});

it.each([
	['later', { description: 'grants.revokeLater', durationMs: 8000 }],
	['clock', { description: 'auth.dispatchPending.clock' }],
	['outdated', { description: 'auth.dispatchOutdated' }],
] as const)('loses its access to the data although the rest is left, and says so: %s', async (state, text) => {
	jest.mocked(paykitEnrolledApps).mockResolvedValue(ok(['independent']));
	jest.mocked(revokeDispatchEnrollments).mockResolvedValueOnce(ok(state));
	jest.mocked(revokeAuthorizedGrant).mockResolvedValueOnce(ok('revoked'));
	const store = await renderSheet(direct);
	await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
	expect(revokeAuthorizedGrant).toHaveBeenCalledWith(expect.objectContaining({ grantId: 'direct' }));
	expect(store.getState().authorizedGrants.byPubky.user.grants).not.toContainEqual(direct);
	// The list behind shows what is left of it.
	expect(refreshAuthorizedGrants).toHaveBeenCalledTimes(1);
	expect(mockNavigation.pop).toHaveBeenCalledWith(2);
	expect(jest.mocked(showToast).mock.calls).toEqual([
		[{ type: 'error', title: 'grants.notFullyRevoked', ...text }],
	]);
	// No run says it again.
	expect(jest.mocked(noteOutdatedTold).mock.calls).toEqual(state === 'outdated' ? [['user']] : []);
});

it('leaves it to a run to say that Ring needs an update when the user hears of another failure', async () => {
	jest.mocked(paykitEnrolledApps).mockResolvedValue(ok(['independent']));
	jest.mocked(revokeDispatchEnrollments).mockResolvedValueOnce(ok('outdated'));
	jest.mocked(revokeAuthorizedGrant).mockResolvedValueOnce(err('offline'));
	await renderSheet(direct);
	await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
	expect(screen.getByRole('alert')).toHaveTextContent('grants.revokeFailed. grants.revokeTryAgain');
	expect(noteOutdatedTold).not.toHaveBeenCalled();
});

it.each<[string, Awaited<ReturnType<typeof revokeAuthorizedGrant>>, boolean, object | undefined]>([
	['it is revoked', ok('revoked'), false, { type: 'success' }],
	['it is not, which the sheet says', err('offline'), false, undefined],
	[
		'it is not, and the sheet was closed',
		err('offline'),
		true,
		{ type: 'error', description: 'grants.revokeTryAgain' },
	],
])('has the messages of runs wait until its own when %s', async (_, answer, isClosed, toast) => {
	const answered = Promise.withResolvers<typeof answer>();
	jest.mocked(paykitEnrolledApps).mockResolvedValue(ok(['independent']));
	jest.mocked(revokeDispatchEnrollments).mockImplementationOnce(async () => {
		expect(holdMessages).toHaveBeenCalledTimes(1);
		return ok('done');
	});
	jest.mocked(revokeAuthorizedGrant).mockReturnValueOnce(answered.promise);
	await renderSheet(direct);
	await act(async () => {
		fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton'));
	});
	expect(revokeAuthorizedGrant).toHaveBeenCalledTimes(1);
	if (isClosed) screen.unmount();
	expect(mockRelease).not.toHaveBeenCalled();
	await act(async () => answered.resolve(answer));
	expect(mockRelease.mock.calls).toEqual([[toast && expect.objectContaining(toast)]]);
	expect(jest.mocked(showToast).mock.calls).toEqual(toast ? mockRelease.mock.calls : []);
	expect(holdMessages).toHaveBeenCalledTimes(1);
});

it('says that whoever manages the pubky has to revoke an app that only they can, after ending its access here', async () => {
	jest.mocked(revokeAuthorizedGrant).mockResolvedValueOnce(ok('revoked'));
	jest.mocked(leftAtDispatch).mockImplementationOnce(async () => {
		expect(revokeAuthorizedGrant).toHaveBeenCalledWith(expect.objectContaining({ grantId: 'parent' }));
		return 'elsewhere';
	});
	const store = await renderSheet();
	await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
	expect(leftAtDispatch).toHaveBeenCalledWith(['parent', 'child', 'sibling'], 'user', grants, [], false);
	expect(store.getState().authorizedGrants.byPubky.user.grants).toEqual([direct]);
	expect(mockNavigation.pop).toHaveBeenCalledWith(2);
	expect(jest.mocked(showToast).mock.calls).toEqual([
		[
			{
				type: 'error',
				title: 'grants.notFullyRevoked',
				description: 'grants.revokeElsewhere',
				durationMs: 8000,
			},
		],
	]);
});

it('does not say that access is revoked when Ring cannot tell whether some of it is left', async () => {
	// Native knows two of the four, one of them for a grant that stays.
	const stays = { ...direct, grant_id: 'chat-direct', client_id: 'chat' };
	jest.mocked(paykitEnrolledApps).mockImplementation(async (_pubky, ids) => ok(ids));
	jest.mocked(knownDispatchApps).mockImplementation(async ids => ids.filter(id => ['chat', 'suite'].includes(id)));
	serverLists([...grants, stays]);
	jest.mocked(revokeAuthorizedGrant).mockResolvedValueOnce(ok('revoked'));
	jest.mocked(leftAtDispatch).mockResolvedValueOnce('unknown');
	await renderSheet(parent, [...grants, stays]);
	await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
	expect(jest.mocked(leftAtDispatch).mock.calls[0][3]).toEqual(['suite', 'chat']);
	expect(jest.mocked(showToast).mock.calls).toEqual([
		[
			{
				type: 'error',
				title: 'grants.notFullyRevoked',
				description: 'grants.revokePaykitUnknown',
				durationMs: 8000,
			},
		],
	]);
});

describe('after native revoked an app that only has a grant for data here', () => {
	const signed = jest.mocked(signedDispatchApps);
	const elsewhere = { signerId: 'cd'.repeat(16), appIds: ['y'.repeat(26)] };
	beforeEach(() => {
		// Native calls it enrolled also when it only has a request that wasn't signed.
		jest.mocked(paykitEnrolledApps).mockImplementation(async (_pubky, ids) => ok(ids));
		jest.mocked(leftAtDispatch).mockImplementation(jest.requireActual('../src/utils/dispatch.ts').leftAtDispatch);
		jest.mocked(revokeAuthorizedGrant).mockResolvedValue(ok('revoked'));
	});

	it.each([
		['only dropped a request that was not signed', async () => [], elsewhere, 'grants.notFullyRevoked'],
		['did so, and the record cannot be read', async () => [], undefined, 'grants.notFullyRevoked'],
		['did not say what it did', () => Promise.reject(new Error('busy')), elsewhere, 'grants.notFullyRevoked'],
		['had signed for it', async (ids: string[]) => ids, elsewhere, 'grants.revoked'],
	])('says whether another one can have approved it: native %s', async (_, answer, record, title) => {
		signed.mockImplementation(answer);
		jest.mocked(readDispatchRecord).mockResolvedValue(record);
		await renderSheet(direct);
		await press();
		// Native lists an app only until it is revoked.
		const [[askedAt], [revokedAt]] = [signed, jest.mocked(revokeDispatchEnrollments)].map(
			call => call.mock.invocationCallOrder,
		);
		expect(askedAt).toBeLessThan(revokedAt);
		expect(jest.mocked(showToast).mock.calls).toEqual([[expect.objectContaining({ title })]]);
	});

	it('still says so when the user tries again, but only once', async () => {
		signed.mockResolvedValue([]);
		jest.mocked(readDispatchRecord).mockResolvedValue(elsewhere);
		jest.mocked(listAuthorizedGrants)
			.mockResolvedValueOnce(ok({ grants, sessionId: 'session' }))
			.mockResolvedValueOnce(err('offline'));
		await renderSheet(direct);
		await press();
		expect(screen.getByRole('alert')).toHaveTextContent('grants.revokeFailed. grants.revokeTryAgain');
		// The request is gone, so native no longer calls the app enrolled.
		jest.mocked(paykitEnrolledApps).mockResolvedValue(ok([]));
		await press();
		expect(showToast).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'grants.notFullyRevoked' }));
		screen.unmount();
		await renderSheet(direct);
		await press();
		expect(showToast).toHaveBeenLastCalledWith(expect.objectContaining({ title: 'grants.revoked' }));
	});

	it('says so also when Ring cannot name the app that is enrolled', async () => {
		signed.mockResolvedValue([]);
		jest.mocked(knownDispatchApps).mockResolvedValue([]);
		jest.mocked(readDispatchRecord).mockResolvedValue(elsewhere);
		await renderSheet(direct);
		await press();
		expect(jest.mocked(showToast).mock.calls).toEqual([
			[expect.objectContaining({ title: 'grants.notFullyRevoked' })],
		]);
	});

	it('says that access is revoked once a revocation that was kept goes through', async () => {
		// Native doesn't list the app while that is kept, and its row has nothing but Paykit.
		signed.mockResolvedValue([]);
		jest.mocked(readDispatchRecord).mockResolvedValue(undefined);
		const row = paykitOnlyGrant('independent');
		serverLists([parent]);
		await renderSheet(row, [parent, row]);
		await press();
		expect(jest.mocked(showToast).mock.calls).toEqual([[expect.objectContaining({ title: 'grants.revoked' })]]);
	});
});

it('says so also when another grant of the app is only for data', async () => {
	const app = { ...direct, grant_id: 'app', capabilities: '/pub/:rw,/pub/pubky-dispatch/v1/apps/a.json:rw' };
	serverLists([app, direct]);
	jest.mocked(revokeAuthorizedGrant).mockResolvedValue(ok('revoked'));
	jest.mocked(leftAtDispatch).mockImplementationOnce(async revoked =>
		revoked.includes('app') ? 'elsewhere' : undefined,
	);
	const store = await renderSheet(app, [app, direct]);
	await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
	expect(leftAtDispatch).toHaveBeenCalledWith(['direct', 'app'], 'user', [app, direct], [], false);
	expect(left(store)).toEqual([]);
	expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ description: 'grants.revokeElsewhere' }));
});

it('keeps the access when its Paykit revocation is not kept for later', async () => {
	jest.mocked(revokeDispatchEnrollments).mockResolvedValueOnce(err('Dispatch unreachable'));
	await renderSheet(direct);
	expect(screen.queryByTestId('RevokeGrantPaykit')).toBeNull();
	await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
	expect(await screen.findByRole('alert')).toHaveTextContent('Dispatch unreachable');
	expect(revokeAuthorizedGrant).not.toHaveBeenCalled();
});

describe('while every app counts as enrolled, as one has no known client ID', () => {
	beforeEach(() => {
		jest.mocked(paykitEnrolledApps).mockImplementation(async (_pubky, ids) => ok(ids));
		jest.mocked(knownDispatchApps).mockImplementation(async ids => ids.filter(id => id === 'chat'));
		jest.mocked(revokeAuthorizedGrant).mockResolvedValue(ok('revoked'));
	});

	it('names only the apps that have Paykit access, and revokes that of all', async () => {
		await renderSheet();
		expect(screen.getByTestId('RevokeGrantPaykit')).toHaveTextContent('grants.revokePaykit {"apps":"chat"}');
		// Either of the two others can be the one without a client ID.
		expect(screen.getByTestId('RevokeGrantPaykitUnknown')).toHaveTextContent('grants.revokePaykitUnknown');
		expect(knownDispatchApps).toHaveBeenCalledWith(expect.any(Array), 'user', grants);
		await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
		expect(jest.mocked(revokeDispatchEnrollments).mock.calls[0][0].clientIds).toEqual([
			'suite',
			'chat',
			'photos\u2029app',
		]);
	});

	it('says that it cannot tell whether an app has Paykit access', async () => {
		await renderSheet(direct);
		expect(screen.getByTestId('RevokeGrantPaykitUnknown')).toHaveTextContent('grants.revokePaykitUnknown');
		await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
		expect(jest.mocked(revokeDispatchEnrollments).mock.calls[0][0].clientIds).toEqual(['independent']);
		expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
	});

	it('says so once when it cannot tell for an app that stays either', async () => {
		jest.mocked(knownDispatchApps).mockResolvedValue([]);
		jest.mocked(paykitEnrolledApps).mockImplementation(async (_pubky, ids) =>
			ids.includes('suite') ? ok(ids) : err('signer store: busy'),
		);
		await renderSheet(parent, [...grants, { ...direct, grant_id: 'chat-direct', client_id: 'chat' }]);
		expect(screen.getAllByText('grants.revokePaykitUnknown')).toHaveLength(1);
	});

	it('says that it cannot tell for an app that stays, too, beside one it names', async () => {
		jest.mocked(paykitEnrolledApps).mockImplementation(async (_, ids) => ok(ids.filter(id => id !== 'suite')));
		await renderSheet(parent, [...grants, own(sibling)]);
		expect(screen.getByTestId('RevokeGrantPaykit')).toHaveTextContent('grants.revokePaykit {"apps":"chat"}');
		expect(screen.getByTestId('RevokeGrantPaykitUnknown')).toHaveTextContent('grants.revokePaykitUnknown');
	});

	it('says that it cannot tell for an app that stays, too, beside another one that it names', async () => {
		jest.mocked(paykitEnrolledApps).mockImplementation(async (_, ids) => ok(ids.filter(id => id !== 'suite')));
		await renderSheet(parent, [...grants, own(child), own(sibling)]);
		expect(screen.getByTestId('RevokeGrantPaykitShared')).toHaveTextContent(
			'grants.revokePaykitShared {"apps":"chat"}',
		);
		expect(screen.getByTestId('RevokeGrantPaykitUnknown')).toBeTruthy();
	});

	it('cannot tell whether Paykit access stays for an app with another grant either', async () => {
		const rows = [parent, sibling, own(sibling)];
		serverLists(rows);
		jest.mocked(paykitEnrolledApps).mockImplementation(async (_, ids) => ok(ids.filter(id => id !== 'suite')));
		await renderSheet(parent, rows);
		expect(screen.queryByTestId('RevokeGrantPaykitShared')).toBeNull();
		expect(screen.getByTestId('RevokeGrantPaykitUnknown')).toHaveTextContent('grants.revokePaykitUnknown');
		await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
		expect(jest.mocked(revokeDispatchEnrollments).mock.calls[0][0].clientIds).toEqual([]);
		expect(showToast).toHaveBeenCalledWith(
			expect.objectContaining({ title: 'grants.notFullyRevoked', description: 'grants.revokePaykitUnknown' }),
		);
	});
});

it.each([
	['could not name', [], ['independent'], 'RevokeGrantPaykit', 'grants.revokePaykit {"apps":"independent"}'],
	['can no longer name', ['independent'], [], 'RevokeGrantPaykitUnknown', 'grants.revokePaykitUnknown'],
])('asks again at confirmation about an app that it %s', async (_, shown, now, id, note) => {
	jest.mocked(paykitEnrolledApps).mockImplementation(async (_pubky, ids) => ok(ids));
	jest.mocked(knownDispatchApps).mockResolvedValue(shown);
	await renderSheet(direct);
	jest.mocked(knownDispatchApps).mockResolvedValue(now);
	await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
	expect(screen.getByTestId(id)).toHaveTextContent(note);
	expect(screen.getByRole('alert')).toHaveTextContent('grants.revokePaykitChanged');
	expect(revokeDispatchEnrollments).not.toHaveBeenCalled();
	expect(revokeAuthorizedGrant).not.toHaveBeenCalled();
});

it.each<[string, string[] | undefined, string[] | undefined, string[]]>([
	['could be checked only now', undefined, ['independent'], ['independent']],
	['can no longer be checked', ['independent'], undefined, []],
])('asks again about an app without a name that %s', async (_, shown, now, revoked) => {
	jest.mocked(knownDispatchApps).mockResolvedValue([]);
	jest.mocked(revokeAuthorizedGrant).mockResolvedValue(ok('revoked'));
	const reads = (ids?: string[]): void => {
		jest.mocked(paykitEnrolledApps).mockResolvedValue(ids ? ok(ids) : err('signer store: busy'));
	};
	reads(shown);
	await renderSheet(direct);
	reads(now);
	await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
	expect(screen.getByRole('alert')).toHaveTextContent('grants.revokePaykitChanged');
	expect(screen.getByTestId('RevokeGrantPaykitUnknown')).toBeTruthy();
	expect(revokeDispatchEnrollments).not.toHaveBeenCalled();
	expect(revokeAuthorizedGrant).not.toHaveBeenCalled();
	// Confirmed as it is now.
	await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
	expect(revokeDispatchEnrollments).toHaveBeenCalledWith(expect.objectContaining({ clientIds: revoked }));
});

describe('asks again at confirmation although it named the same app as going both times', () => {
	// `suite` and `chat` go with the parent, and `photos` has another grant.
	const photos = { ...sibling, client_id: 'photos' };
	const rows = [parent, child, photos, { ...direct, client_id: 'photos' }];
	const reads = (enrolled: string[], known: string[]): void => {
		const among = (ids: string[], all: string[]): string[] => ids.filter(id => all.includes(id));
		jest.mocked(paykitEnrolledApps).mockImplementation(async (_pubky, ids) => ok(among(ids, enrolled)));
		jest.mocked(knownDispatchApps).mockImplementation(async ids => among(ids, known));
	};
	const all = ['suite', 'chat', 'photos'];

	it.each([
		['one that stays became uncertain', ['chat'], ['chat'], ['chat', 'photos'], ['chat'], 'Unknown'],
		['another that goes became uncertain', ['chat'], ['chat'], ['chat', 'suite'], ['chat'], 'Unknown'],
		['another that goes was uncertain and has Paykit', all, ['chat'], ['chat', 'suite'], ['chat', 'suite'], ''],
		['one that stays was uncertain and has Paykit', all, ['chat'], all, ['chat', 'photos'], 'Shared'],
	])('%s', async (_, enrolled, known, enrolledNow, knownNow, note) => {
		serverLists(rows);
		reads(enrolled, known);
		await renderSheet(parent, rows);
		reads(enrolledNow, knownNow);
		await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
		expect(screen.getByRole('alert')).toHaveTextContent('grants.revokePaykitChanged');
		expect(screen.getByTestId(`RevokeGrantPaykit${note}`)).toBeTruthy();
		expect(revokeDispatchEnrollments).not.toHaveBeenCalled();
		expect(revokeAuthorizedGrant).not.toHaveBeenCalled();
	});
});

it.each([
	['its name is known', ['chat']],
	['any app may be the one without a name', []],
])('asks again when the grant that keeps Paykit is gone at the Homeserver: %s', async (_, named) => {
	jest.mocked(paykitEnrolledApps).mockImplementation(async (_pubky, ids) => ok(ids));
	jest.mocked(knownDispatchApps).mockResolvedValue(named);
	jest.mocked(revokeAuthorizedGrant).mockResolvedValue(ok('revoked'));
	serverLists([parent, child]);
	await renderSheet(parent, [parent, child, own(child)]);
	await press();
	expect(screen.getByRole('alert')).toHaveTextContent('grants.revokePaykitChanged');
	expect(revokeDispatchEnrollments).not.toHaveBeenCalled();
	expect(revokeAuthorizedGrant).not.toHaveBeenCalled();
	await press();
	expect(jest.mocked(revokeDispatchEnrollments).mock.calls[0][0].clientIds).toEqual(['suite', 'chat']);
});

it('asks again when an app of the suite has Paykit and got its own access meanwhile', async () => {
	jest.mocked(paykitEnrolledApps).mockImplementation(async (_, ids) => ok(ids.filter(id => id === 'chat')));
	serverLists([...grants, own(child)]);
	await renderSheet();
	await press();
	expect(screen.getByRole('alert')).toHaveTextContent('grants.revokePaykitChanged');
	expect(screen.getByTestId('RevokeGrantPaykitShared')).toBeTruthy();
	expect(revokeDispatchEnrollments).not.toHaveBeenCalled();
	expect(revokeAuthorizedGrant).not.toHaveBeenCalled();
});

describe('when the Homeserver cannot list the grants', () => {
	const reason = 'Pkarr: the DHT did not answer';
	let warn: jest.SpyInstance;
	beforeEach(() => {
		warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
	});
	afterEach(() => warn.mockRestore());

	it('revokes nothing and asks for another try, with the technical reason only in the log', async () => {
		jest.mocked(listAuthorizedGrants).mockResolvedValue(err(reason));
		await renderSheet(direct);
		await press();
		expect(screen.getByRole('alert')).toHaveTextContent('grants.revokeFailed. grants.revokeTryAgain');
		expect(screen.getByText('common.retry')).toBeVisible();
		expect(warn).toHaveBeenCalledWith(expect.any(String), reason);
		expect(revokeDispatchEnrollments).not.toHaveBeenCalled();
		expect(revokeAuthorizedGrant).not.toHaveBeenCalled();
	});

	it('asks for that in a toast when the sheet was closed meanwhile', async () => {
		const listed = Promise.withResolvers<Awaited<ReturnType<typeof listAuthorizedGrants>>>();
		jest.mocked(listAuthorizedGrants).mockReturnValueOnce(listed.promise);
		await renderSheet(direct);
		await act(async () => {
			fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton'));
		});
		screen.unmount();
		await act(async () => listed.resolve(err(reason)));
		expect(jest.mocked(showToast).mock.calls).toEqual([
			[{ type: 'error', title: 'grants.revokeFailed', description: 'grants.revokeTryAgain' }],
		]);
		expect(warn).toHaveBeenCalledWith(expect.any(String), reason);
		expect(revokeAuthorizedGrant).not.toHaveBeenCalled();
	});

	it.each([
		'homeservers.signInRequired',
		'homeservers.accountChanged',
		'pubkyErrors.homeserverNotFound',
		'auth.dispatchPending.clock',
	])('keeps a text that says what the user can do: %s', async text => {
		jest.mocked(listAuthorizedGrants).mockResolvedValue(err(text));
		await renderSheet(direct);
		await press();
		expect(screen.getByRole('alert')).toHaveTextContent(text);
		expect(warn).not.toHaveBeenCalled();
	});
});

describe('when the Homeserver cannot revoke the grant after it listed them', () => {
	const reason = 'Request failed: error sending request for url';
	let warn: jest.SpyInstance;
	beforeEach(() => {
		warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
	});
	afterEach(() => warn.mockRestore());

	it('keeps it and asks for another try, with the technical reason only in the log', async () => {
		jest.mocked(revokeAuthorizedGrant).mockResolvedValueOnce(err(reason));
		const store = await renderSheet(direct);
		await press();
		expect(screen.getByRole('alert')).toHaveTextContent('grants.revokeFailed. grants.revokeTryAgain');
		expect(warn).toHaveBeenCalledWith(expect.any(String), reason);
		expect(left(store)).toContain(direct.grant_id);
		jest.mocked(revokeAuthorizedGrant).mockResolvedValueOnce(ok('revoked'));
		await act(async () => fireEvent.press(screen.getByText('common.retry')));
		expect(left(store)).not.toContain(direct.grant_id);
	});

	it.each([
		'homeservers.accountChanged',
		'pubkyErrors.homeserverNotFound',
		'auth.dispatchPending.clock',
		'grants.listChanged',
	])('keeps a text that says what the user can do: %s', async text => {
		jest.mocked(revokeAuthorizedGrant).mockResolvedValueOnce(err(text));
		await renderSheet(direct);
		await press();
		expect(screen.getByRole('alert')).toHaveTextContent(text);
		expect(warn).not.toHaveBeenCalled();
	});
});

it('goes on without asking again when only the app being removed enrolled since', async () => {
	await renderSheet(direct);
	expect(screen.queryByTestId('RevokeGrantPaykit')).toBeNull();
	jest.mocked(paykitEnrolledApps).mockResolvedValue(ok(['independent']));
	jest.mocked(revokeAuthorizedGrant).mockResolvedValueOnce(ok('revoked'));
	await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
	// Its Paykit access goes with it, though the sheet hadn't seen it.
	expect(revokeDispatchEnrollments).toHaveBeenCalledWith(expect.objectContaining({ clientIds: ['independent'] }));
	expect(revokeAuthorizedGrant).toHaveBeenCalledTimes(1);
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

it('says when it cannot check Paykit, and still revokes the access', async () => {
	// Records whose key is missing: their Paykit access can't be checked or revoked here.
	jest.mocked(paykitEnrolledApps).mockResolvedValue(err('auth.dispatchRefused.any'));
	jest.mocked(revokeAuthorizedGrant).mockResolvedValueOnce(ok('revoked'));
	await renderSheet(direct);
	expect(screen.getByTestId('RevokeGrantPaykitUnknown')).toHaveTextContent('grants.revokePaykitUnknown');
	expect(screen.getByTestId('RevokeGrantConfirmButton')).toBeEnabled();
	await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
	expect(revokeDispatchEnrollments).toHaveBeenCalledWith(expect.objectContaining({ clientIds: [] }));
	expect(revokeAuthorizedGrant).toHaveBeenCalledTimes(1);
});

it('asks again when the sheet said that Paykit stays and Ring now finds that it goes', async () => {
	jest.mocked(paykitEnrolledApps).mockResolvedValue(err('keychain locked'));
	await renderSheet(direct);
	expect(screen.getByTestId('RevokeGrantPaykitUnknown')).toHaveTextContent('grants.revokePaykitUnknown');
	jest.mocked(paykitEnrolledApps).mockResolvedValue(ok(['independent']));
	await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
	expect(screen.getByRole('alert')).toHaveTextContent('grants.revokePaykitChanged');
	expect(screen.getByTestId('RevokeGrantPaykit')).toHaveTextContent(/^grants\.revokePaykit \{.*independent/);
	expect(revokeDispatchEnrollments).not.toHaveBeenCalled();
	expect(revokeAuthorizedGrant).not.toHaveBeenCalled();

	jest.mocked(revokeAuthorizedGrant).mockResolvedValueOnce(ok('revoked'));
	await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
	expect(revokeDispatchEnrollments).toHaveBeenCalledWith(expect.objectContaining({ clientIds: ['independent'] }));
	expect(revokeAuthorizedGrant).toHaveBeenCalledTimes(1);
});

it('goes on when a second child being removed enrolled after the note named the first', async () => {
	jest.mocked(paykitEnrolledApps).mockImplementation(async (_pubky, ids) => ok(ids.filter(id => id === 'chat')));
	await renderSheet();
	jest.mocked(paykitEnrolledApps).mockImplementation(async (_pubky, ids) => ok(ids.filter(id => id !== 'suite')));
	jest.mocked(revokeAuthorizedGrant).mockResolvedValueOnce(ok('revoked'));
	await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
	expect(revokeDispatchEnrollments).toHaveBeenCalledWith(
		expect.objectContaining({ clientIds: ['chat', 'photos\u2029app'] }),
	);
});

it.each([
	['an app that is signed in', direct, 1],
	['an app that never used its approval', paykitOnlyGrant('shop.example'), 0],
])('says who has to revoke the Paykit access of %s when another signer manages the pubky', async (_, app, calls) => {
	jest.mocked(paykitEnrolledApps).mockImplementation(async (_pubky, ids) => ok(ids));
	jest.mocked(revokeDispatchEnrollments).mockResolvedValueOnce(ok('elsewhere'));
	jest.mocked(revokeAuthorizedGrant).mockResolvedValue(ok('revoked'));
	const store = await renderSheet(app, [...grants.filter(item => item !== app), app]);
	await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
	expect(revokeAuthorizedGrant).toHaveBeenCalledTimes(calls);
	// Trying again here can't work, so there is no row for it, nor Retry.
	expect(store.getState().authorizedGrants.byPubky.user.grants).not.toContainEqual(app);
	expect(mockNavigation.pop).toHaveBeenCalledWith(2);
	// The text is long: it stays until it is read.
	expect(jest.mocked(showToast).mock.calls).toEqual([
		[{ type: 'error', title: 'grants.notFullyRevoked', description: 'grants.revokeElsewhere', durationMs: 8000 }],
	]);
});

describe('an app that never used its approval', () => {
	const unused = paykitOnlyGrant('shop.example');

	it('loses Paykit and its row, with nothing to revoke at the Homeserver', async () => {
		jest.mocked(paykitEnrolledApps).mockImplementation(async (_pubky, ids) => ok(ids));
		const store = await renderSheet(unused, [...grants, unused]);
		expect(screen.getByTestId('RevokeGrantPaykit')).toHaveTextContent(/^grants\.revokePaykit \{/);
		// All of it, also at the largest text size.
		expect(screen.getByText('grants.paykitOnly').props.numberOfLines).toBeUndefined();
		await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
		expect(revokeDispatchEnrollments).toHaveBeenCalledWith(
			expect.objectContaining({ clientIds: ['shop.example'] }),
		);
		expect(revokeAuthorizedGrant).not.toHaveBeenCalled();
		expect(store.getState().authorizedGrants.byPubky.user.grants).toEqual(grants);
		expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
	});

	it.each<[string, Awaited<ReturnType<typeof revokeDispatchEnrollments>>, string]>([
		['later', ok('later'), 'grants.revokeLaterPaykitOnly'],
		['only with the right time', ok('clock'), 'auth.dispatchPending.clock'],
		['only after an update of Ring', ok('outdated'), 'auth.dispatchOutdated'],
		// The sheet has no title that says what failed.
		['with another try', err('grants.revokeTryAgain'), 'grants.revokeFailed. grants.revokeTryAgain'],
	])('stays, with Retry, while its revocation can finish %s', async (_, answer, text) => {
		jest.mocked(paykitEnrolledApps).mockImplementation(async (_pubky, ids) => ok(ids));
		jest.mocked(revokeDispatchEnrollments).mockResolvedValueOnce(answer);
		const store = await renderSheet(unused, [...grants, unused]);
		await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
		expect(screen.getByRole('alert')).toHaveTextContent(text);
		expect(screen.getByText('common.retry')).toBeVisible();
		expect(store.getState().authorizedGrants.byPubky.user.grants).toContainEqual(unused);
		expect(showToast).not.toHaveBeenCalled();
		expect(noteOutdatedTold).toHaveBeenCalledTimes(text === 'auth.dispatchOutdated' ? 1 : 0);
	});

	it.each<[string, PaykitRevocation, string]>([
		['later', 'later', 'grants.revokeLater'],
		['only with the right time', 'clock', 'auth.dispatchPending.clock'],
		['only after an update of Ring', 'outdated', 'auth.dispatchOutdated'],
	])('loses what it gave itself meanwhile, although its revocation can finish %s', async (_, state, text) => {
		jest.mocked(paykitEnrolledApps).mockImplementation(async (_pubky, ids) => ok(ids));
		const store = await renderSheet(unused, [...grants, unused]);
		jest.mocked(revokeDispatchEnrollments).mockImplementationOnce(async () => {
			serverLists([...grants, { ...direct, grant_id: 'own', client_id: 'shop.example' }]);
			return ok(state);
		});
		jest.mocked(revokeAuthorizedGrant).mockImplementation(async () => {
			serverLists(grants);
			return ok('revoked');
		});
		await press();
		expect(revokedIds()).toEqual(['own']);
		expect(left(store)).toEqual(grants.map(item => item.grant_id));
		// The list behind shows what is left of it.
		expect(refreshAuthorizedGrants).toHaveBeenCalledWith(expect.objectContaining({ forceReload: true }));
		expect(showToast).toHaveBeenCalledWith(
			expect.objectContaining({ title: 'grants.notFullyRevoked', description: text }),
		);
	});

	it('stays when Ring cannot read its Paykit access', async () => {
		jest.mocked(paykitEnrolledApps).mockResolvedValue(err('keychain locked'));
		const store = await renderSheet(unused, [...grants, unused]);
		expect(screen.queryByTestId('RevokeGrantPaykit')).toBeNull();
		await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
		expect(screen.getByRole('alert')).toHaveTextContent('grants.revokeFailed. grants.revokeTryAgain');
		expect(store.getState().authorizedGrants.byPubky.user.grants).toHaveLength(grants.length + 1);
	});

	it.each<[string, string[] | undefined, string[]]>([
		['could not check it before', undefined, []],
		['could name it before', ['shop.example'], ['shop.example']],
	])('goes without asking again when Ring finds it without its name and %s', async (_, shown, named) => {
		jest.mocked(paykitEnrolledApps).mockResolvedValue(shown ? ok(shown) : err('keychain locked'));
		jest.mocked(knownDispatchApps).mockResolvedValue(named);
		const store = await renderSheet(unused, [...grants, unused]);
		jest.mocked(paykitEnrolledApps).mockResolvedValue(ok(['shop.example']));
		jest.mocked(knownDispatchApps).mockResolvedValue([]);
		await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
		expect(revokeDispatchEnrollments).toHaveBeenCalledWith(
			expect.objectContaining({ clientIds: ['shop.example'] }),
		);
		expect(store.getState().authorizedGrants.byPubky.user.grants).toEqual(grants);
	});

	it('stays, still named, when Ring can no longer read its Paykit access', async () => {
		jest.mocked(paykitEnrolledApps).mockResolvedValue(ok(['shop.example']));
		await renderSheet(unused, [...grants, unused]);
		jest.mocked(paykitEnrolledApps).mockResolvedValue(err('keychain locked'));
		await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
		expect(screen.getByRole('alert')).toHaveTextContent('grants.revokeFailed. grants.revokeTryAgain');
		expect(screen.getByTestId('RevokeGrantPaykit')).toHaveTextContent(/shop\.example/);
		expect(revokeDispatchEnrollments).not.toHaveBeenCalled();
	});

	it('does not stop another app from being revoked', async () => {
		jest.mocked(paykitEnrolledApps).mockResolvedValue(ok(['independent']));
		jest.mocked(revokeAuthorizedGrant).mockResolvedValueOnce(ok('revoked'));
		const store = await renderSheet(direct, [...grants, unused]);
		await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
		expect(store.getState().authorizedGrants.byPubky.user.grants).toEqual([parent, child, sibling, unused]);
	});
});

it('revokes nothing when the Homeserver answers for another session', async () => {
	jest.mocked(paykitEnrolledApps).mockResolvedValue(ok(['independent']));
	jest.mocked(listAuthorizedGrants).mockResolvedValue(ok({ grants, sessionId: 'new-session' }));
	await renderSheet(direct);
	await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
	expect(await screen.findByRole('alert')).toHaveTextContent('grants.listChanged');
	expect(revokeDispatchEnrollments).not.toHaveBeenCalled();
});

it('says it cannot check Paykit when only a shared app ID could not be checked', async () => {
	jest.mocked(paykitEnrolledApps).mockImplementation(async (_pubky, ids) =>
		ids.includes('chat') ? err('auth.dispatchRefused.any') : ok([]),
	);
	await renderSheet(parent, [...grants, own(child)]);
	expect(screen.getByTestId('RevokeGrantPaykitUnknown')).toHaveTextContent('grants.revokePaykitUnknown');
});

it('names an app found enrolled even when a shared app ID could not be checked', async () => {
	jest.mocked(paykitEnrolledApps).mockImplementation(async (_pubky, ids) =>
		ids.includes(sibling.client_id) ? err('keychain locked') : ok(ids.filter(id => id === 'chat')),
	);
	await renderSheet(parent, [...grants, own(sibling)]);
	expect(screen.getByTestId('RevokeGrantPaykit')).toHaveTextContent(/^grants\.revokePaykit \{/);
	// And says the shared one couldn't be checked.
	expect(screen.getByTestId('RevokeGrantPaykitUnknown')).toHaveTextContent('grants.revokePaykitUnknown');
});

it('asks again when a shared app ID enrolled after the sheet checked', async () => {
	const rows = [...grants, own(child)];
	serverLists(rows);
	await renderSheet(parent, rows);
	expect(screen.queryByTestId('RevokeGrantPaykitShared')).toBeNull();
	jest.mocked(paykitEnrolledApps).mockImplementation(async (_, ids) => ok(ids.filter(id => id === 'chat')));
	await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
	expect(screen.getByTestId('RevokeGrantPaykitShared')).toBeTruthy();
	expect(screen.getByRole('alert')).toHaveTextContent('grants.revokePaykitChanged');
	expect(revokeAuthorizedGrant).not.toHaveBeenCalled();
});

it('asks again when Paykit can no longer be checked at confirmation', async () => {
	await renderSheet(direct);
	jest.mocked(paykitEnrolledApps).mockResolvedValue(err('keychain locked'));
	await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
	expect(screen.getByTestId('RevokeGrantPaykitUnknown')).toHaveTextContent('grants.revokePaykitUnknown');
	expect(revokeAuthorizedGrant).not.toHaveBeenCalled();
});

describe('closed while a revocation runs', () => {
	const start = async (): Promise<{
		store: ReturnType<typeof mountSheet>;
		finish: (result: Awaited<ReturnType<typeof revokeAuthorizedGrant>>) => Promise<void>;
	}> => {
		const { promise, resolve } = Promise.withResolvers<Awaited<ReturnType<typeof revokeAuthorizedGrant>>>();
		jest.mocked(revokeAuthorizedGrant).mockReturnValueOnce(promise);
		const store = await renderSheet(direct);
		await act(async () => {
			fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton'));
		});
		expect(screen.getByText('common.staysRunning')).toBeVisible();
		fireEvent.press(screen.getByText('common.close'));
		expect(hideSheet).toHaveBeenCalledWith('revoke-grant');
		screen.unmount();
		return { store, finish: async result => act(async () => resolve(result)) };
	};

	it('goes on and says when the access is gone', async () => {
		const { store, finish } = await start();
		expect(showToast).not.toHaveBeenCalled();
		await finish(ok('revoked'));
		expect(store.getState().authorizedGrants.byPubky.user.grants).not.toContainEqual(direct);
		expect(showToast).toHaveBeenCalledTimes(1);
		expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
	});

	it.each(['before', 'after'])('goes on when the list behind loads again %s it is sent', async moment => {
		const listed = Promise.withResolvers<Awaited<ReturnType<typeof listAuthorizedGrants>>>();
		const revoked = Promise.withResolvers<Awaited<ReturnType<typeof revokeAuthorizedGrant>>>();
		jest.mocked(paykitEnrolledApps).mockResolvedValue(ok(['independent']));
		jest.mocked(listAuthorizedGrants).mockReturnValueOnce(listed.promise);
		jest.mocked(revokeAuthorizedGrant).mockReturnValueOnce(revoked.promise);
		const store = await renderSheet(direct);
		await act(async () => {
			fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton'));
		});
		screen.unmount();
		if (moment === 'before') store.dispatch(loadAuthorizedGrantsStarted(request));
		await act(async () => listed.resolve(ok({ grants, sessionId: 'session' })));
		expect(revokeAuthorizedGrant).toHaveBeenCalledTimes(1);
		if (moment === 'after') store.dispatch(loadAuthorizedGrantsStarted(request));
		await act(async () => revoked.resolve(ok('revoked')));
		expect(store.getState().authorizedGrants.byPubky.user.grants).not.toContainEqual(direct);
		expect(showToast).toHaveBeenCalledTimes(1);
		expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type: 'success' }));
	});

	it.each([
		['goes on when another app with nothing but Paykit left', direct, 'success'],
		['revokes nothing when that app left by itself', paykitOnlyGrant('shop.example'), 'error'],
	])('%s', async (_, grant, type) => {
		const unused = paykitOnlyGrant('shop.example');
		const sent = Promise.withResolvers<Awaited<ReturnType<typeof revokeDispatchEnrollments>>>();
		jest.mocked(paykitEnrolledApps).mockImplementation(async (_pubky, ids) => ok(ids));
		jest.mocked(revokeDispatchEnrollments).mockImplementationOnce(async ({ isCurrent }) => {
			const result = await sent.promise;
			return isCurrent() ? result : err('grants.listChanged');
		});
		if (grant === direct) {
			jest.mocked(revokeAuthorizedGrant).mockImplementationOnce(async ({ isCurrent }) =>
				isCurrent() ? ok('revoked') : err('grants.listChanged'),
			);
		}
		const store = await renderSheet(grant, [...grants, unused]);
		await act(async () => {
			fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton'));
		});
		expect(revokeDispatchEnrollments).toHaveBeenCalledTimes(1);
		screen.unmount();
		store.dispatch(removeAuthorizedGrant({ pubky: 'user', grantId: unused.grant_id }));
		await act(async () => sent.resolve(ok('done')));
		expect(showToast).toHaveBeenCalledTimes(1);
		expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ type }));
		expect(store.getState().authorizedGrants.byPubky.user.grants).toEqual(
			grants.filter(({ grant_id }) => grant_id !== grant.grant_id),
		);
	});

	it('says when it failed', async () => {
		const { store, finish } = await start();
		await finish(err('offline'));
		expect(store.getState().authorizedGrants.byPubky.user.grants).toEqual(grants);
		expect(showToast).toHaveBeenCalledTimes(1);
		expect(showToast).toHaveBeenCalledWith({
			type: 'error',
			title: 'grants.revokeFailed',
			description: 'grants.revokeTryAgain',
		});
	});

	it('starts no second one when the sheet is opened again', async () => {
		const { finish } = await start();
		await renderSheet(direct);
		await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
		expect(screen.getByRole('alert')).toHaveTextContent('grants.revokeInProgress');
		expect(revokeAuthorizedGrant).toHaveBeenCalledTimes(1);
		await finish(ok('revoked'));
	});

	it('starts none for another row of the same app: the first takes that, too', async () => {
		const { finish } = await start();
		await renderSheet({ ...child, client_id: 'independent' });
		await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
		expect(screen.getByRole('alert')).toHaveTextContent('grants.revokeInProgress');
		expect(revokeAuthorizedGrant).toHaveBeenCalledTimes(1);
		await finish(ok('revoked'));
	});

	it('starts one for another app', async () => {
		const { finish } = await start();
		await renderSheet(sibling);
		jest.mocked(revokeAuthorizedGrant).mockResolvedValueOnce(ok('revoked'));
		await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
		expect(revokeAuthorizedGrant).toHaveBeenLastCalledWith(expect.objectContaining({ grantId: 'sibling' }));
		await finish(ok('revoked'));
	});
});

describe('an app with a second client ID, which writes the same record', () => {
	const record = `/pub/pubky-dispatch/v1/apps/${'b'.repeat(26)}.json`;
	const older = { ...direct, grant_id: 'old-grant', client_id: 'old.example', capabilities: `${record}:rw` };
	const newer = { ...older, grant_id: 'new-grant', client_id: 'new.example', issued_at: 2 };
	const rows = [older, newer];
	let enrolled: string[] = [];
	const enrollmentReads = async (_pubky: string, ids: string[]) =>
		ok(ids.filter(id => enrolled.includes(id)));
	// Native disconnects the app under both IDs, unless a test says otherwise.
	const nativeLeaves = (...after: string[]): void => {
		jest.mocked(revokeDispatchEnrollments).mockImplementation(async () => {
			enrolled = after;
			return ok('done');
		});
	};
	const toldTitle = () =>
		jest.mocked(showToast).mock.calls.map(([toast]) => [toast.title, toast.description]);
	const success = [['grants.revoked', 'grants.revokedDescription']];
	const unsure = [['grants.notFullyRevoked', 'grants.revokePaykitUnknown']];
	const passed = () => jest.mocked(revokeDispatchEnrollments).mock.calls.map(([{ clientIds }]) => clientIds);
	const note = (testID: string) => screen.queryByTestId(testID)?.props.children as string | undefined;
	const goes = (...apps: string[]) => `grants.revokePaykit ${JSON.stringify({ apps: apps.join(', ') })}`;

	beforeEach(() => {
		enrolled = [older.client_id, newer.client_id];
		jest.mocked(paykitEnrolledApps).mockImplementation(enrollmentReads);
		jest.mocked(revokeAuthorizedGrant).mockResolvedValue(ok('revoked'));
		nativeLeaves();
		serverLists(rows);
	});

	it.each([
		{ tapped: newer, other: older },
		{ tapped: older, other: newer },
	])('says that revoking $tapped.client_id goes for both, and passes only it', async ({ tapped, other }) => {
		await renderSheet(tapped, rows);
		expect(note('RevokeGrantPaykit')).toBe(goes(tapped.client_id, other.client_id));
		await press();
		expect(passed()).toEqual([[tapped.client_id]]);
		expect(revokedIds()).toEqual([tapped.grant_id]);
		expect(toldTitle()).toEqual(success);
	});

	it('says that the enrolled one keeps Paykit when the one revoked is not enrolled', async () => {
		enrolled = [older.client_id];
		nativeLeaves(older.client_id);
		await renderSheet(newer, rows);
		expect(note('RevokeGrantPaykitShared')).toBe(
			`grants.revokePaykitShared ${JSON.stringify({ apps: older.client_id })}`,
		);
		expect(note('RevokeGrantPaykit')).toBeUndefined();
		expect(screen.queryByTestId('RevokeGrantEverywhere')).toBeNull();
		await press();
		expect(passed()).toEqual([[]]);
		expect(revokedIds()).toEqual([newer.grant_id]);
		// It is the same app at the Dispatch.
		expect(toldTitle()).toEqual([
			['grants.notFullyRevoked', `grants.revokePaykitShared ${JSON.stringify({ apps: older.client_id })}`],
		]);
	});

	it('says that revoking a suite also goes for an app of it that stays and writes the same record', async () => {
		const suite = { ...parent, capabilities: `${record}:rw` };
		const app = { ...child, capabilities: `${record}:rw` };
		const appRows = [suite, app, { ...own(app), capabilities: `${record}:rw` }];
		enrolled = [suite.client_id, app.client_id];
		serverLists(appRows);
		await renderSheet(suite, appRows);
		expect(note('RevokeGrantPaykit')).toBe(goes(suite.client_id, app.client_id));
		expect(screen.queryByTestId('RevokeGrantPaykitShared')).toBeNull();
		await press();
		expect(passed()).toEqual([[suite.client_id]]);
		expect(toldTitle()).toEqual(success);
	});

	it.each<[string, () => void]>([
		['is still enrolled', () => nativeLeaves(older.client_id)],
		[
			'cannot be read',
			() =>
				jest.mocked(revokeDispatchEnrollments).mockImplementation(async () => {
					jest.mocked(paykitEnrolledApps).mockResolvedValue(err('keychain locked'));
					return ok('done');
				}),
		],
	])('is no success when the other one %s afterwards', async (_, after) => {
		after();
		await renderSheet(newer, rows);
		await press();
		expect(toldTitle()).toEqual(unsure);
	});

	it.each([
		{ unread: newer.client_id, sent: [] },
		{ unread: older.client_id, sent: [newer.client_id] },
	])('is no success when $unread cannot be read', async ({ unread, sent }) => {
		jest
			.mocked(paykitEnrolledApps)
			.mockImplementation(async (pubky, ids) =>
				ids.includes(unread) ? err('keychain locked') : enrollmentReads(pubky, ids),
			);
		await renderSheet(newer, rows);
		expect(screen.getByTestId('RevokeGrantPaykitUnknown')).toBeTruthy();
		expect(screen.queryByTestId('RevokeGrantEverywhere')).toBeNull();
		await press();
		expect(passed()).toEqual([sent]);
		expect(toldTitle()).toEqual(unsure);
	});

	it.each([
		['writes the record but is not enrolled', older],
		['only reads the record', { ...older, capabilities: `${record}:r` }],
	])('changes nothing when the other one %s', async (_, other) => {
		enrolled = other === older ? [newer.client_id] : enrolled;
		nativeLeaves(...(other === older ? [] : [older.client_id]));
		serverLists([other, newer]);
		await renderSheet(newer, [other, newer]);
		expect(note('RevokeGrantPaykit')).toBe(goes(newer.client_id));
		expect(screen.queryByTestId('RevokeGrantPaykitShared')).toBeNull();
		expect(screen.getByTestId('RevokeGrantEverywhere')).toBeTruthy();
		await press();
		expect(passed()).toEqual([[newer.client_id]]);
		expect(toldTitle()).toEqual(success);
	});

	it.each([
		{ change: 'starts to go too', shown: [newer.client_id], now: [older.client_id, newer.client_id] },
		{ change: 'now keeps Paykit', shown: [older.client_id, newer.client_id], now: [older.client_id] },
	])('asks again when the other one $change since the sheet opened', async ({ shown, now }) => {
		enrolled = shown;
		await renderSheet(newer, rows);
		enrolled = now;
		await press();
		expect(screen.getByRole('alert')).toHaveTextContent('grants.revokePaykitChanged');
		expect(revokeDispatchEnrollments).not.toHaveBeenCalled();
		expect(revokeAuthorizedGrant).not.toHaveBeenCalled();
	});

	const shared = (apps: string) => `grants.revokePaykitShared ${JSON.stringify({ apps })}`;
	// The tapped grant is not the one that writes the record, which can go while the sheet is open.
	const data = { ...newer, grant_id: 'data-grant', capabilities: '/pub/data/:rw' };

	it.each<[string, boolean]>([
		['', false],
		[' and the list is loaded again', true],
	])('still links them once the grant that showed it is gone%s', async (_, isReloaded) => {
		enrolled = [older.client_id];
		nativeLeaves(older.client_id);
		serverLists([data, newer, older]);
		const store = await renderSheet(data, [data, newer, older]);
		serverLists([data, older]);
		if (isReloaded) {
			await act(async () => {
				store.dispatch(loadAuthorizedGrantsStarted({ pubky: 'user', requestId: 2 }));
				store.dispatch(
					loadAuthorizedGrantsSucceeded({
						pubky: 'user',
						sessionId: 'session',
						requestId: 2,
						grants: [data, older],
					}),
				);
			});
		}
		expect(note('RevokeGrantPaykitShared')).toBe(shared(older.client_id));
		await press();
		expect(toldTitle()).toEqual([['grants.notFullyRevoked', shared(older.client_id)]]);
	});

	it('says that the other one goes, too, when it cannot be read', async () => {
		jest
			.mocked(paykitEnrolledApps)
			.mockImplementation(async (pubky, ids) =>
				ids.includes(older.client_id) ? err('keychain locked') : enrollmentReads(pubky, ids),
			);
		await renderSheet(newer, rows);
		expect(note('RevokeGrantPaykit')).toBe(goes(newer.client_id, older.client_id));
		expect(screen.queryByTestId('RevokeGrantPaykitShared')).toBeNull();
	});

	it('does not say that an app of a suite keeps it when the suite cannot be read', async () => {
		const suite = { ...parent, capabilities: `${record}:rw` };
		const app = { ...child, capabilities: `${record}:rw` };
		const appRows = [suite, app, { ...own(app), capabilities: `${record}:rw` }];
		enrolled = [app.client_id];
		serverLists(appRows);
		jest
			.mocked(paykitEnrolledApps)
			.mockImplementation(async (pubky, ids) =>
				ids.includes(suite.client_id) ? err('keychain locked') : enrollmentReads(pubky, ids),
			);
		await renderSheet(suite, appRows);
		expect(screen.getByTestId('RevokeGrantPaykitUnknown')).toBeTruthy();
		expect(screen.queryByTestId('RevokeGrantPaykitShared')).toBeNull();
	});

	it.each<[string, 'separate' | 'linked', boolean]>([
		['the linked check fails', 'linked', true],
		['only the separate check finds it enrolled', 'linked', false],
	])('never says that an app of a suite keeps it when %s', async (_, odd, fails) => {
		const suite = { ...parent, capabilities: `${record}:rw` };
		const app = { ...child, capabilities: `${record}:rw` };
		const appRows = [suite, app, { ...own(app), capabilities: `${record}:rw` }];
		enrolled = [suite.client_id, app.client_id];
		serverLists(appRows);
		// The suite is read first, then the app as one that stays, then as one linked to the suite.
		let reads = 0;
		jest.mocked(paykitEnrolledApps).mockImplementation(async (pubky, ids) => {
			if (!ids.includes(app.client_id)) return enrollmentReads(pubky, ids);
			const isSeparate = reads++ % 2 === 0;
			if (isSeparate !== (odd === 'separate')) return enrollmentReads(pubky, ids);
			return fails ? err('keychain locked') : ok([]);
		});
		await renderSheet(suite, appRows);
		expect(note('RevokeGrantPaykit')).toBe(goes(suite.client_id, app.client_id));
		expect(screen.queryByTestId('RevokeGrantPaykitShared')).toBeNull();
	});

	// A suite and its app write the same record. The app has a grant of its own, which can go.
	const suite = { ...parent, capabilities: `${record}:rw` };
	const app = { ...child, capabilities: `${record}:rw` };
	const appRows = [suite, app, { ...own(app), capabilities: `${record}:rw` }];

	it('asks once when the grant goes that kept an app of a suite while the sheet was open', async () => {
		enrolled = [app.client_id];
		serverLists(appRows);
		await renderSheet(suite, appRows);
		serverLists([suite, app]);
		await press();
		expect(screen.getByRole('alert')).toHaveTextContent('grants.revokePaykitChanged');
		expect(note('RevokeGrantPaykit')).toBe(goes(app.client_id));
		expect(screen.queryByTestId('RevokeGrantPaykitShared')).toBeNull();
		await press();
		expect(passed()).toEqual([[app.client_id]]);
		expect(toldTitle()).toEqual(success);
	});

	it('remembers that two apps of a suite are one once the grant that showed it is gone', async () => {
		const group = { ...parent, capabilities: '/pub/:rw' };
		const first = { ...child, capabilities: '/pub/data/:rw' };
		const second = { ...sibling, client_id: 'photos', capabilities: '/pub/data/:rw' };
		const firstOwn = { ...own(first), capabilities: `${record}:rw` };
		const secondOwn = { ...own(second), capabilities: `${record}:rw` };
		const suiteRows = [group, first, second, firstOwn, secondOwn];
		enrolled = [first.client_id, second.client_id];
		serverLists(suiteRows);
		await renderSheet(group, suiteRows);
		// Now the first one goes with the suite, and with it the Paykit access of the second.
		serverLists([group, first, second, secondOwn]);
		await press();
		expect(note('RevokeGrantPaykit')).toBe(goes(first.client_id, second.client_id));
		expect(screen.queryByTestId('RevokeGrantPaykitShared')).toBeNull();
	});

	it('links two apps that write the same record at different times', async () => {
		const group = { ...parent, capabilities: '/pub/:rw' };
		const other = { ...child, capabilities: '/pub/data/:rw' };
		const groupOwn = { ...own(group), capabilities: `${record}:rw` };
		const otherOwn = { ...own(other), capabilities: `${record}:rw` };
		enrolled = [group.client_id, other.client_id];
		serverLists([group, other, groupOwn]);
		await renderSheet(group, [group, other, groupOwn]);
		serverLists([group, other, otherOwn]);
		await press();
		expect(note('RevokeGrantPaykit')).toBe(goes(group.client_id, other.client_id));
		expect(screen.queryByTestId('RevokeGrantPaykitShared')).toBeNull();
	});

	it('remembers a link seen in a list that it rejects', async () => {
		enrolled = [older.client_id];
		nativeLeaves(older.client_id);
		await renderSheet(data, [data, older]);
		serverLists([data, older]);
		jest
			.mocked(listAuthorizedGrants)
			.mockResolvedValueOnce(ok({ grants: [data, newer, older], sessionId: 'another' }));
		await press();
		expect(screen.getByRole('alert')).toHaveTextContent('grants.listChanged');
		await press();
		expect(note('RevokeGrantPaykitShared')).toBe(shared(older.client_id));
	});

	it('remembers a link first seen at confirmation', async () => {
		enrolled = [older.client_id];
		nativeLeaves(older.client_id);
		serverLists([data, newer, older]);
		await renderSheet(data, [data, older]);
		await press();
		expect(note('RevokeGrantPaykitShared')).toBe(shared(older.client_id));
		serverLists([data, older]);
		await press();
		expect(toldTitle()).toEqual([['grants.notFullyRevoked', shared(older.client_id)]]);
	});

	it('does not say that an app loses what its own check found it does not have', async () => {
		enrolled = [suite.client_id];
		serverLists(appRows);
		// As below, the app is read as one that stays, then as one linked to the suite.
		let reads = 0;
		jest
			.mocked(paykitEnrolledApps)
			.mockImplementation(async (pubky, ids) =>
				ids.includes(app.client_id) && reads++ % 2 === 1
					? err('keychain locked')
					: enrollmentReads(pubky, ids),
			);
		await renderSheet(suite, appRows);
		expect(note('RevokeGrantPaykit')).toBe(goes(suite.client_id));
		expect(screen.queryByTestId('RevokeGrantPaykitShared')).toBeNull();
	});

	it('does not start while the other one is being revoked', async () => {
		const answer = Promise.withResolvers<Awaited<ReturnType<typeof revokeDispatchEnrollments>>>();
		jest.mocked(revokeDispatchEnrollments).mockReturnValueOnce(answer.promise);
		await renderSheet(newer, rows);
		// It is still running, so don't wait for the press.
		await act(async () => {
			fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton'));
		});
		screen.unmount();
		await renderSheet(older, rows);
		await press();
		expect(screen.getByRole('alert')).toHaveTextContent('grants.revokeInProgress');
		expect(revokeDispatchEnrollments).toHaveBeenCalledTimes(1);
		await act(async () => answer.resolve(ok('done')));
	});
});

it.each<[string, () => void]>([
	[
		'read',
		() =>
			jest
				.mocked(paykitEnrolledApps)
				.mockImplementation(async (_pubky, ids) => (ids.includes('chat') ? err('keychain locked') : ok([]))),
	],
	[
		'named',
		() => {
			jest.mocked(paykitEnrolledApps).mockImplementation(async (_pubky, ids) => ok(ids));
			jest.mocked(knownDispatchApps).mockImplementation(async ids => ids.filter(id => id !== 'chat'));
		},
	],
])('is no success when an app that may keep Paykit cannot be %s', async (_, unknown) => {
	unknown();
	serverLists([...grants, own(child)]);
	jest.mocked(revokeAuthorizedGrant).mockResolvedValue(ok('revoked'));
	await renderSheet(parent, [...grants, own(child)]);
	await press();
	expect(showToast).toHaveBeenCalledWith(
		expect.objectContaining({ title: 'grants.notFullyRevoked', description: 'grants.revokePaykitUnknown' }),
	);
});

it('is no success when Paykit cannot be checked, though nothing else is left to tell', async () => {
	jest.mocked(paykitEnrolledApps).mockResolvedValue(err('keychain locked'));
	jest.mocked(revokeAuthorizedGrant).mockResolvedValueOnce(ok('revoked'));
	await renderSheet(direct);
	await press();
	expect(showToast).toHaveBeenCalledWith(
		expect.objectContaining({ title: 'grants.notFullyRevoked', description: 'grants.revokePaykitUnknown' }),
	);
});
