import React from 'react';
import { usePreventRemove } from '@react-navigation/native';
import { act, fireEvent, render, screen, within } from '@testing-library/react-native';
import { err, ok } from '@synonymdev/result';
import RevokeGrantSheet from '../src/sheets/RevokeGrantSheet';
import { revokeAuthorizedGrant } from '../src/utils/pubky';
import { refreshAuthorizedGrants } from '../src/utils/authorizedGrants';
import reducer, {
	loadAuthorizedGrantsSucceeded,
	removeAuthorizedGrant,
} from '../src/store/slices/authorizedGrantsSlice';
import type { AuthorizedGrantsState } from '../src/store/slices/authorizedGrantsSlice';
import type { GrantInfo } from '../src/types/pubky';
import { hideSheet } from '../src/sheets/sheetNavigation';
import { showToast } from '../src/utils/toast';

const mockDispatch = jest.fn();
const mockPop = jest.fn();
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
const mockGrants = [parent, child, sibling, direct];
const mockState = { authorizedGrants: { byPubky: {} } as AuthorizedGrantsState };

jest.mock('react-redux', () => ({
	useDispatch: () => mockDispatch,
	useSelector: (select: (state: typeof mockState) => unknown) => select(mockState),
	useStore: () => ({ getState: () => mockState }),
}));
jest.mock('@react-navigation/native', () => ({ usePreventRemove: jest.fn() }));
jest.mock('immer', () => jest.requireActual('../node_modules/immer/dist/cjs/index.js'));
jest.mock('../src/store/slices/pubkysSlice.ts', () => {
	const { createAction } = require('@reduxjs/toolkit');
	return { removePubky: createAction('pubky/remove'), resetPubkys: createAction('pubky/reset') };
});
jest.mock('../src/navigation/hooks.ts', () => ({
	useTypedNavigation: () => ({ isFocused: () => true, pop: mockPop }),
}));
jest.mock('../src/sheets/sheetNavigation.tsx', () => ({ hideSheet: jest.fn() }));
jest.mock('../src/utils/toast', () => ({ showToast: jest.fn() }));
jest.mock('../src/utils/authorizedGrants.ts', () => ({ refreshAuthorizedGrants: jest.fn() }));
jest.mock('../src/utils/pubky.ts', () => ({ revokeAuthorizedGrant: jest.fn() }));
jest.mock('../src/i18n', () => ({ t: (key: string) => key }));
jest.mock('react-i18next', () => ({
	useTranslation: () => ({
		t: (key: string, options?: Record<string, unknown>) =>
			options ? key + ' ' + JSON.stringify(options) : key,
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
	mockState.authorizedGrants.byPubky.user = {
		sessionId: 'session',
		status: 'success',
		hasLoaded: true,
		count: mockGrants.length,
		grants: mockGrants,
	};
});

const sheet = (grant: GrantInfo = parent) => (
	<RevokeGrantSheet
		route={{ params: { pubky: 'user', sessionId: 'session', grant } } as never}
		navigation={{} as never}
	/>
);

const checkRevocationRetry = async (grant: GrantInfo): Promise<void> => {
	jest
		.mocked(revokeAuthorizedGrant)
		.mockResolvedValueOnce(err('Network unavailable'))
		.mockResolvedValueOnce(ok('revoked'));
	render(sheet(grant));
	expect(screen.getByText('grants.keysAfterRevoke')).toBeVisible();
	if (grant === parent) {
		expect(screen.getByText('chat')).toBeVisible();
		expect(screen.getByText('photos\\u{2029}app')).toBeVisible();
		expect(screen.queryByText('independent')).toBeNull();
	}
	fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton'));
	expect(usePreventRemove).toHaveBeenLastCalledWith(true, expect.any(Function));
	expect(await screen.findByText('Network unavailable')).toBeVisible();
	expect(usePreventRemove).toHaveBeenLastCalledWith(false, expect.any(Function));
	expect(mockDispatch).not.toHaveBeenCalled();
	expect(hideSheet).not.toHaveBeenCalled();
	await act(async () => fireEvent.press(screen.getByText('common.retry')));
	expect(revokeAuthorizedGrant).toHaveBeenLastCalledWith({
		pubky: 'user',
		sessionId: 'session',
		grantId: grant.grant_id,
		isCurrent: expect.any(Function),
	});
	expect(mockDispatch).toHaveBeenCalledWith(
		removeAuthorizedGrant({ pubky: 'user', grantId: grant.grant_id }),
	);
	expect(refreshAuthorizedGrants).toHaveBeenCalledWith({
		pubky: 'user',
		dispatch: mockDispatch,
		forceReload: true,
	});
	expect(mockPop).toHaveBeenCalledWith(2);
};

// The first render also transforms React Native components on a cold Jest cache.
it.each([parent, child, direct])(
	'keeps a failed $kind revocation open for retry',
	checkRevocationRetry,
	15_000,
);

it('blocks cached revocation while refreshing and never mixes in a new server’s children', () => {
	const entries = mockState.authorizedGrants.byPubky;
	const original = entries.user;
	entries.user = { ...original, status: 'loading' };
	const { rerender } = render(sheet());
	expect(screen.getByTestId('RevokeGrantConfirmButton')).toBeDisabled();

	entries.user = { ...original, sessionId: 'new-session', grants: [parent, { ...child, client_id: 'new' }] };
	rerender(sheet());
	expect(screen.queryByText('new')).toBeNull();
	expect(screen.getByTestId('RevokeGrantConfirmButton')).toBeDisabled();
	fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton'));
	expect(revokeAuthorizedGrant).not.toHaveBeenCalled();
	expect(screen.getByTestId('RevokeGrantCancelButton')).toBeEnabled();
});

it('requires the selected grant to still exist in the refreshed list', () => {
	mockState.authorizedGrants.byPubky.user.grants = [direct];
	render(sheet());
	expect(screen.getByTestId('RevokeGrantConfirmButton')).toBeDisabled();
});

const delayRevocation = () => {
	let finish!: (result: Awaited<ReturnType<typeof revokeAuthorizedGrant>>) => void;
	jest.mocked(revokeAuthorizedGrant).mockReturnValueOnce(
		new Promise(resolve => {
			finish = resolve;
		}),
	);
	render(sheet());
	fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton'));
	return finish;
};

it('does not apply a late success to another session with the same grant ID', async () => {
	const finish = delayRevocation();
	const entries = mockState.authorizedGrants.byPubky;
	entries.user = { ...entries.user, sessionId: 'new-session' };
	await act(async () => finish(ok('revoked')));
	expect(mockDispatch).not.toHaveBeenCalled();
	expect(showToast).not.toHaveBeenCalled();
	expect(mockPop).not.toHaveBeenCalled();
	expect(screen.getByTestId('RevokeGrantCancelButton')).toBeEnabled();
});

it('honors a confirmed revocation if the same session refreshed while it was in flight', async () => {
	const finish = delayRevocation();
	const entries = mockState.authorizedGrants.byPubky;
	entries.user = { ...entries.user, grants: [...mockGrants] };
	await act(async () => finish(ok('revoked')));
	expect(mockDispatch).toHaveBeenCalledWith(removeAuthorizedGrant({ pubky: 'user', grantId: 'parent' }));
	expect(mockPop).toHaveBeenCalledWith(2);
});

it('scrolls a long server error separately from the retry and cancel buttons', async () => {
	const message = 'x'.repeat(4096);
	jest.mocked(revokeAuthorizedGrant).mockResolvedValueOnce(err(message));
	render(sheet());
	await act(async () => fireEvent.press(screen.getByTestId('RevokeGrantConfirmButton')));
	const content = within(screen.getByTestId('RevokeGrantScrollView'));
	expect(content.getByRole('alert')).toHaveTextContent(message);
	expect(content.queryByText('common.retry')).toBeNull();
	expect(content.queryByText('common.cancel')).toBeNull();
});

it.each([parent, child])('keeps a stored $kind ID out of the revocation instructions', grant => {
	render(sheet({ ...grant, client_id: 'suite\u202e.id' }));
	expect(
		screen.getByText(grant.kind === 'parent' ? 'grants.revokeParent' : 'grants.revokeChild'),
	).toBeVisible();
	expect(screen.getByText('suite\\u{202E}.id')).toBeVisible();
});

it.each([
	[child, ['parent', 'sibling', 'direct']],
	[parent, ['direct']],
] as const)(
	'removes only the affected grants and updates the count after confirmed revocation',
	(grant, remaining) => {
		const state: AuthorizedGrantsState = {
			byPubky: { user: { hasLoaded: true, count: 4, grants: mockGrants, status: 'success', requestId: 1 } },
		};
		const revoked = reducer(state, removeAuthorizedGrant({ pubky: 'user', grantId: grant.grant_id }));
		const lateResponse = loadAuthorizedGrantsSucceeded({
			pubky: 'user',
			requestId: 1,
			grants: mockGrants,
			sessionId: 'session',
		});
		const entry = reducer(revoked, lateResponse).byPubky.user;
		expect(entry.grants.map(row => row.grant_id)).toEqual(remaining);
		expect(entry.count).toBe(remaining.length);
		expect(entry.requestId).toBeUndefined();
	},
);
