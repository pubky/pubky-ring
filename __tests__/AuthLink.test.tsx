import React from 'react';
import { act, fireEvent, renderAsync, screen } from '@testing-library/react-native';
import { err, ok } from '@synonymdev/result';
import { grantDelegationSupport, parseDeepLink, type PubkyDeepLinkDetails } from '@synonymdev/react-native-pubky';
import AuthLink from '../src/authLink/AuthLink';
import { authLink, onAuthLinkBack } from '../src/authLink/native';
import { shouldShowEnablePasskeyPrompt } from '../src/passkey/enablePrompt';
import { watchAuthReview, watchLinkReviews } from '../src/utils/authReview';
import { needsManagementWarning } from '../src/utils/managementWarning';
import type { ConfirmAuthPayload } from '../src/sheets/types';
import type { Pubky } from '../src/types/pubky';

jest.mock('immer', () => jest.requireActual('../node_modules/immer/dist/cjs/index.js'));
jest.mock('@synonymdev/react-native-pubky');
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('../src/i18n', () => ({ __esModule: true, default: { t: (key: string) => key } }));
jest.mock('../src/authLink/native', () => ({
	authLink: { readLink: jest.fn(), complete: jest.fn() },
	onAuthLinkBack: jest.fn(),
}));
jest.mock('../src/passkey/enablePrompt', () => ({ shouldShowEnablePasskeyPrompt: jest.fn() }));
jest.mock('../src/passkey/readyHint', () => ({}));
jest.mock('../src/utils/pubky', () => ({ isParentGrantPending: () => false }));
jest.mock('../src/utils/authorizedGrants', () => ({}));
jest.mock('../src/utils/managementWarning', () => ({ needsManagementWarning: jest.fn(async () => false) }));
jest.mock('../src/utils/toast', () => ({}));
jest.mock('../src/utils/store-helpers', () => ({ getStore: () => mockState }));
jest.mock('../src/sheets/sheetNavigation', () => ({ navigationRef: { isReady: () => false } }));
jest.mock('../src/components/Sheet', () => ({
	SheetCard: require('react-native').View,
	SheetLayout: require('react-native').View,
}));
jest.mock('../src/screens/ConfirmAuth', () => ({
	ConfirmAuthRequest: ({ payload }: { payload: ConfirmAuthPayload }) =>
		require('react').createElement(require('react-native').View, { testID: 'review', payload }),
}));
jest.mock('../src/screens/SelectPubky', () => ({
	SelectPubkyContent: (props: object) =>
		require('react').createElement(require('react-native').View, { ...props, testID: 'picker' }),
}));
jest.mock('react-redux', () => ({
	useSelector: (selector: (state: unknown) => unknown) => selector(mockState),
}));

const signer = '8um71us3fyw6h8wbcxb5ar3rwusy1a6u49956ikzojg3gcwd1dty';
const query = 'relay=https://relay.example/inbox&secret=test';
const url = `pubkyauth://signin?${query}`;
const details = {
	url,
	scheme: 'pubkyauth',
	kind: 'signin',
	relay: 'https://relay.example/inbox',
	secret: 'test',
} as const;
let mockState = {
	pubky: { pubkys: {} as Record<string, Partial<Pubky>> },
	settings: { signedTermsOfUse: true, showOnboarding: false, autoAuth: true },
};

const open = async (link = url, parsed: PubkyDeepLinkDetails | null = details): Promise<void> => {
	jest.mocked(authLink.readLink).mockResolvedValue(link);
	jest.mocked(parseDeepLink).mockResolvedValue(parsed ? ok(parsed) : err('Unknown link'));
	await renderAsync(<AuthLink requestId="one" />);
};

describe('Android link routing', () => {
	beforeEach(() => {
		jest.clearAllMocks();
		mockState = {
			...mockState,
			pubky: { pubkys: { primary: { signedUp: true }, pending: { signedUp: false } } },
		};
		jest.mocked(shouldShowEnablePasskeyPrompt).mockResolvedValue(false);
	});

	it('reviews the normalized link even with developer Auto Auth enabled', async () => {
		await open(`pubkyring://${url}`);
		expect(screen.getByTestId('review').props.payload).toMatchObject({
			pubky: 'primary',
			authUrl: url,
			isDeeplink: true,
		});
		expect(authLink.complete).not.toHaveBeenCalled();
	});

	it('offers multiple eligible identities and reviews the selected one', async () => {
		mockState.pubky.pubkys[`pk:${signer}`] = { signedUp: true };
		await open();
		expect(screen.queryByTestId('review')).toBeNull();
		await act(async () => {
			fireEvent(screen.getByTestId('picker'), 'pubkyPress', `pk:${signer}`);
		});
		expect(screen.getByTestId('review').props.payload.pubky).toBe(`pk:${signer}`);
	});

	it('honors a required grant signer without offering the picker', async () => {
		mockState.pubky.pubkys[`pk:${signer}`] = { signedUp: true };
		await open(`pubkyauth://signin_grant?${query}&spk=${signer}`, { ...details, kind: 'signin_grant' });
		expect(screen.getByTestId('review').props.payload.pubky).toBe(`pk:${signer}`);
		expect(screen.queryByTestId('picker')).toBeNull();
	});

	it('has the review warn of write access to the files Ring manages the pubky with', async () => {
		jest.mocked(needsManagementWarning).mockResolvedValueOnce(true);
		await open();
		expect(screen.getByTestId('review').props.payload.managementWarning).toBe(true);
	});

	it.each([
		['a sign-in', url, details, false],
		['a link for the full app', 'pubkyauth://direct_signup?hs=test', { ...details, kind: 'direct_signup', homeserver: 'test' }, false],
		['a link with nothing behind it', 'pubkyring://', null, true],
	] as const)('counts as newer than a request open in the full app: %s', async (_, link, parsed, isLatest) => {
		const isStillLatest = watchAuthReview();
		await open(link, parsed);
		expect(isStillLatest()).toBe(isLatest);
	});

	it.each(['closed', 'replaced'])('does not count as newer once its sheet was %s while it was parsed', async end => {
		const parsed = Promise.withResolvers<void>();
		jest.mocked(authLink.readLink).mockResolvedValue(url);
		jest.mocked(parseDeepLink).mockImplementation(() => parsed.promise.then(() => ok(details)));
		await renderAsync(<AuthLink requestId="one" />);
		const isStillLatest = watchAuthReview();
		if (end === 'replaced') await screen.unmountAsync();
		else act(() => jest.mocked(onAuthLinkBack).mock.calls[0][1]());
		await act(async () => parsed.resolve());
		expect(isStillLatest()).toBe(true);
	});

	it('tells an older request of the same app once it shows the new one', async () => {
		const shown = jest.fn();
		const stop = watchLinkReviews(shown);
		const checked = Promise.withResolvers<boolean>();
		jest.mocked(needsManagementWarning).mockReturnValueOnce(checked.promise);
		await open();
		expect(shown).not.toHaveBeenCalled();
		await act(async () => checked.resolve(false));
		expect(shown).toHaveBeenCalledTimes(1);
		expect(shown).toHaveBeenCalledWith(expect.objectContaining({ rawUrl: url }));
		stop();
	});

	it('tells it also while the user still chooses a pubky', async () => {
		mockState.pubky.pubkys[`pk:${signer}`] = { signedUp: true };
		const shown = jest.fn();
		const stop = watchLinkReviews(shown);
		await open();
		expect(shown).toHaveBeenCalledTimes(1);
		stop();
	});

	it.each(['missing signer', 'setup', 'passkey prompt', 'callback', 'signup', 'delegated approval', 'Paykit enrollment'])(
		'leaves %s to the full app without authorizing',
		async reason => {
			if (reason === 'setup') mockState.pubky.pubkys = {};
			if (reason === 'passkey prompt') jest.mocked(shouldShowEnablePasskeyPrompt).mockResolvedValue(true);
			if (reason === 'missing signer') {
				await open(`pubkyauth://signin_grant?${query}&spk=${signer}`, { ...details, kind: 'signin_grant' });
			} else if (reason === 'callback') {
				await open(url, { ...details, x_success: 'example://done' });
			} else if (reason === 'delegated approval') {
				jest.mocked(grantDelegationSupport).mockResolvedValue(ok('supported'));
				await open('pubkyauth://parent_grant?relay=https://relay.example/inbox', {
					scheme: 'pubkyauth',
					url: 'pubkyauth://parent_grant?relay=https://relay.example/inbox',
					kind: 'parent_grant',
					relay: 'https://relay.example/inbox',
					capabilities: [{ path: '/pub/example/', permission: 'rw' }],
					client_id: 'example.app',
					client_public_key: 'client-pubky',
					ephemeral_public_key: 'ephemeral-key',
				});
			} else if (reason === 'Paykit enrollment') {
				await open(`pubkyauth://signin_grant?${query}&x-pubky-dispatch-request=test`, {
					...details,
					kind: 'signin_grant',
				});
			} else if (reason === 'signup') {
				await open('pubkyauth://direct_signup?hs=test', {
					...details,
					kind: 'direct_signup',
					homeserver: 'test',
				});
			} else await open();
			expect(authLink.complete).toHaveBeenCalledTimes(1);
			expect(authLink.complete).toHaveBeenCalledWith('one', true);
			expect(screen.queryByTestId('review')).toBeNull();
			expect(screen.queryByTestId('picker')).toBeNull();
		},
	);

	it('does not forward a late result after Back', async () => {
		const pending = Promise.withResolvers<boolean>();
		jest.mocked(shouldShowEnablePasskeyPrompt).mockReturnValueOnce(pending.promise);
		await open();
		const [, close] = jest.mocked(onAuthLinkBack).mock.calls[0];
		act(() => close());
		await act(async () => pending.resolve(true));
		expect(authLink.complete).toHaveBeenCalledTimes(1);
		expect(authLink.complete).toHaveBeenCalledWith('one', false);
	});
});
