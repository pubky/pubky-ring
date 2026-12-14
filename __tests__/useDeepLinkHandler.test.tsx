import { renderHook, waitFor } from '@testing-library/react-native';
import { useDeepLinkHandler } from '../src/hooks/useDeepLinkHandler';
import { beginAuthReview } from '../src/utils/authReview';
import { InputAction, type ParsedInput } from '../src/utils/inputParser';
import {
	handleExpectedSignerUnavailable,
	handleNoPubkysAvailable,
	routeInputWithContext,
	showAuthPubkySelection,
} from '../src/utils/inputHandlerUtils';
import { showSheet } from '../src/sheets/sheetNavigation.tsx';
import { setDeepLink } from '../src/store/slices/pubkysSlice';
import { markPasskeyEnablePromptSeen, shouldShowEnablePasskeyPrompt } from '../src/passkey/enablePrompt.ts';
import type { Pubky } from '../src/types/pubky';

// React Native's export condition selects Immer's untransformed ESM build in Jest.
jest.mock('immer', () => jest.requireActual('../node_modules/immer/dist/cjs/index.js'));

// The selectors and router modules pull native modules in; the hook needs none of them.
jest.mock('../src/utils/pubky.ts', () => ({
	truncateStr: (value: string) => value,
	truncatePubky: (value: string) => `short(${value})`,
}));
jest.mock('@synonymdev/react-native-pubky');
jest.mock('@synonymdev/react-native-toast', () => ({ showToast: jest.fn() }));
jest.mock('../src/sheets/sheetNavigation.tsx', () => ({ showSheet: jest.fn(), hideSheet: jest.fn() }));
jest.mock('../src/i18n', () => ({ __esModule: true, default: { t: (key: string) => key } }));
jest.mock('../src/utils/actions/authAction', () => ({ handleAuthAction: jest.fn() }));
jest.mock('../src/utils/actions/importAction', () => ({ handleImportAction: jest.fn() }));
jest.mock('../src/utils/actions/migrateAction', () => ({ handleMigrateAction: jest.fn() }));
jest.mock('../src/utils/actions/signupAction', () => ({
	handleSignupAction: jest.fn(),
	handleDirectSignupAction: jest.fn(),
}));
jest.mock('../src/utils/actions/inviteAction', () => ({ handleInviteAction: jest.fn() }));

jest.mock('../src/utils/inputHandlerUtils', () => ({
	routeInputWithContext: jest.fn(() => Promise.resolve()),
	showAuthPubkySelection: jest.fn(),
	handleNoPubkysAvailable: jest.fn(),
	handleExpectedSignerUnavailable: jest.fn(),
}));

jest.mock('../src/passkey/enablePrompt.ts', () => ({
	shouldShowEnablePasskeyPrompt: jest.fn(async () => false),
	markPasskeyEnablePromptSeen: jest.fn(),
}));

const mockDispatch = jest.fn();
let mockState: { pubky: { pubkys: Record<string, Partial<Pubky>>; deepLink: string } };

jest.mock('react-redux', () => ({
	useDispatch: () => mockDispatch,
	useSelector: (selector: (state: unknown) => unknown) => selector(mockState),
}));

const USER = '8um71us3fyw6h8wbcxb5ar3rwusy1a6u49956ikzojg3gcwd1dty';
const OTHER = '5jsjx1o6fzu6aeeo697r3i5rx15zq41kikcye8wtwdqm4nb4tryo';
const signedUp = { signedUp: true } as Partial<Pubky>;
const notSetUp = { signedUp: false } as Partial<Pubky>;

const authLink = (expectedSigner?: string): ParsedInput => {
	const rawUrl =
		'pubkyauth://signin_grant?caps=/pub/pubky.app/:rw&relay=https://relay.example/inbox&secret=s';
	return {
		action: InputAction.Auth,
		data: {
			action: InputAction.Auth,
			params: {
				kind: 'signin_grant',
				relay: 'https://relay.example/inbox',
				secret: 's',
				caps: ['/pub/pubky.app/:rw'],
				...(expectedSigner ? { expectedSigner } : {}),
			},
			rawUrl,
		},
		source: 'deeplink',
		rawInput: rawUrl,
	};
};

const run = (parsed: ParsedInput, pubkys: Record<string, Partial<Pubky>>): void => {
	mockState = { pubky: { pubkys, deepLink: JSON.stringify(parsed) } };
	renderHook(() => useDeepLinkHandler());
};

describe('useDeepLinkHandler with an expected signer', () => {
	beforeEach(() => {
		jest.clearAllMocks();
	});

	it('opens the named pubky without the picker', async () => {
		const parsed = authLink(USER);
		run(parsed, { [OTHER]: signedUp, [`pk:${USER}`]: signedUp });

		await waitFor(() =>
			expect(routeInputWithContext).toHaveBeenCalledWith(parsed, `pk:${USER}`, 'deeplink', mockDispatch),
		);
		expect(showAuthPubkySelection).not.toHaveBeenCalled();
		expect(handleExpectedSignerUnavailable).not.toHaveBeenCalled();
	});

	it('explains when the named pubky is not in Ring instead of using another', async () => {
		run(authLink(USER), { [OTHER]: signedUp });

		await waitFor(() =>
			expect(handleExpectedSignerUnavailable).toHaveBeenCalledWith(`short(${USER})`, false),
		);
		expect(mockDispatch).toHaveBeenCalledWith(setDeepLink(''));
		expect(routeInputWithContext).not.toHaveBeenCalled();
		expect(showAuthPubkySelection).not.toHaveBeenCalled();
	});

	it('explains when the named pubky is in Ring but not set up', async () => {
		run(authLink(USER), { [OTHER]: signedUp, [USER]: notSetUp });

		await waitFor(() => expect(handleExpectedSignerUnavailable).toHaveBeenCalledWith(`short(${USER})`, true));
		expect(routeInputWithContext).not.toHaveBeenCalled();
		expect(handleNoPubkysAvailable).not.toHaveBeenCalled();
	});
});

describe('useDeepLinkHandler without an expected signer', () => {
	beforeEach(() => {
		jest.clearAllMocks();
	});

	it('supersedes a pending auth review when a newer link opens the picker', async () => {
		const olderReviewIsCurrent = beginAuthReview();
		const parsed = authLink();
		run(parsed, { [OTHER]: signedUp, [USER]: signedUp });

		await waitFor(() => expect(showAuthPubkySelection).toHaveBeenCalledWith(parsed, 'deeplink'));
		expect(olderReviewIsCurrent()).toBe(false);
		expect(routeInputWithContext).not.toHaveBeenCalled();
	});

	it('keeps a single-identity link pending until the revocation sheet closes', async () => {
		const olderReviewIsCurrent = beginAuthReview();
		const parsed = authLink();
		mockState = { pubky: { pubkys: { [OTHER]: signedUp }, deepLink: JSON.stringify(parsed) } };
		const { rerender } = renderHook(useDeepLinkHandler, { initialProps: true });
		expect(olderReviewIsCurrent()).toBe(false);
		expect(shouldShowEnablePasskeyPrompt).not.toHaveBeenCalled();
		expect(routeInputWithContext).not.toHaveBeenCalled();
		expect(mockDispatch).not.toHaveBeenCalled();

		rerender(false);
		await waitFor(() =>
			expect(routeInputWithContext).toHaveBeenCalledWith(parsed, OTHER, 'deeplink', mockDispatch),
		);
		expect(routeInputWithContext).toHaveBeenCalledTimes(1);
		expect(showAuthPubkySelection).not.toHaveBeenCalled();
	});
});

describe('useDeepLinkHandler one-time passkey enable sheet', () => {
	beforeEach(() => {
		jest.clearAllMocks();
		(shouldShowEnablePasskeyPrompt as jest.Mock).mockResolvedValue(false);
	});

	it.each<{
		scenario: string;
		expectedSigner?: string;
		pubkys: Record<string, Partial<Pubky>>;
		expectedPubky: string | undefined;
	}>([
		{
			scenario: 'a single pubky',
			pubkys: { [OTHER]: signedUp },
			expectedPubky: OTHER,
		},
		{
			scenario: 'an expected signer',
			expectedSigner: USER,
			pubkys: { [OTHER]: signedUp, [`pk:${USER}`]: signedUp },
			expectedPubky: `pk:${USER}`,
		},
		{
			scenario: 'multiple pubkys',
			pubkys: { [OTHER]: signedUp, [USER]: signedUp },
			expectedPubky: undefined,
		},
	])('shows the enable-passkey sheet first and marks it seen for $scenario', async ({ expectedSigner, pubkys, expectedPubky }) => {
		(shouldShowEnablePasskeyPrompt as jest.Mock).mockResolvedValue(true);
		const parsed = authLink(expectedSigner);
		run(parsed, pubkys);

		await waitFor(() =>
			expect(showSheet).toHaveBeenCalledWith('enable-passkey', {
				pendingAuth: { parsedInput: parsed, pubky: expectedPubky },
			}),
		);
		expect(markPasskeyEnablePromptSeen).toHaveBeenCalledTimes(1);
		expect(mockDispatch).toHaveBeenCalledWith(setDeepLink(''));
		expect(routeInputWithContext).not.toHaveBeenCalled();
		expect(showAuthPubkySelection).not.toHaveBeenCalled();
	});

	it.each<{
		scenario: string;
		expectedSigner?: string;
		pubkys: Record<string, Partial<Pubky>>;
		expectedHandler: jest.Mock;
	}>([
		{
			scenario: 'no authorizable pubkys exist',
			pubkys: { [OTHER]: notSetUp },
			expectedHandler: handleNoPubkysAvailable as jest.Mock,
		},
		{
			scenario: 'expectedSigner is unavailable',
			expectedSigner: USER,
			pubkys: { [OTHER]: signedUp },
			expectedHandler: handleExpectedSignerUnavailable as jest.Mock,
		},
	])('does not show or burn the one-time prompt when $scenario', async ({ expectedSigner, pubkys, expectedHandler }) => {
		(shouldShowEnablePasskeyPrompt as jest.Mock).mockResolvedValue(true);
		run(authLink(expectedSigner), pubkys);

		await waitFor(() => expect(expectedHandler).toHaveBeenCalled());
		expect(shouldShowEnablePasskeyPrompt).not.toHaveBeenCalled();
		expect(markPasskeyEnablePromptSeen).not.toHaveBeenCalled();
		expect(showSheet).not.toHaveBeenCalled();
	});
});
