import { ok, err } from '@synonymdev/result';
import { grantDelegationSupport, parseDeepLink } from '@synonymdev/react-native-pubky';
import { createConfirmAuthPayload, handleAuthAction } from '../src/utils/actions/authAction';
import { beginAuthReview } from '../src/utils/authReview';
import { getAutoAuth } from '../src/store/selectors/settingsSelectors';
import { initialState as settings } from '../src/store/shapes/settings';
import { initialState as pubky } from '../src/store/shapes/pubky';
import { initialState as ui } from '../src/store/shapes/ui';
import { getAutoAuthFromStore } from '../src/utils/store-helpers';
import { isParentGrantPending, performAuth } from '../src/utils/pubky';
import { navigationRef, showSheet } from '../src/sheets/sheetNavigation';
import { showToast } from '@synonymdev/react-native-toast';
import { syncAuthorizedGrantsAfterAuth } from '../src/utils/authorizedGrants';
import { publishPasskeyReadyHint } from '../src/passkey/readyHint';
import type { RootState } from '../src/types';

// React Native's export condition selects Immer's untransformed ESM build in Jest.
jest.mock('immer', () => jest.requireActual('../node_modules/immer/dist/cjs/index.js'));

jest.mock('../src/utils/authorizedGrants.ts', () => ({
	refreshAuthorizedGrants: jest.fn(),
	refreshAuthorizedGrantsAfterAuthorization: jest.fn(),
	syncAuthorizedGrantsAfterAuth: jest.fn(),
}));
import { InputAction } from '../src/utils/inputParser';

jest.mock('@synonymdev/react-native-pubky');

jest.mock('../src/i18n', () => ({
	__esModule: true,
	default: {
		t: (key: string) => key,
	},
}));

jest.mock('@synonymdev/react-native-toast', () => ({
	__esModule: true,
	showToast: jest.fn(),
}));

jest.mock('@react-navigation/native', () => ({
	createNavigationContainerRef: () => ({
		isReady: () => true,
		getRootState: jest.fn(() => ({ index: 0, routes: [{ name: 'Home' }] })),
		addListener: jest.fn(),
		dispatch: jest.fn(),
	}),
	CommonActions: { reset: (payload: unknown) => ({ type: 'RESET', payload }) },
}));
jest.mock('../src/sheets/sheetNavigation.tsx', () => {
	const sheets = jest.requireActual('../src/sheets/sheetNavigation.tsx');
	return { ...sheets, showSheet: jest.fn(sheets.showSheet) };
});

jest.mock('../src/utils/pubky', () => ({
	__esModule: true,
	performAuth: jest.fn(),
	isParentGrantPending: jest.fn(() => false),
	truncatePubky: (value: string) => `short(${value})`,
}));

jest.mock('../src/utils/store-helpers', () => ({
	__esModule: true,
	getAuthorizedGrantCountFromStore: jest.fn(() => 0),
	getAutoAuthFromStore: jest.fn(() => false),
}));

jest.mock('../src/utils/xCallback', () => ({
	__esModule: true,
	openXSuccess: jest.fn(),
	openXError: jest.fn(),
}));

jest.mock('../src/passkey/readyHint.ts', () => ({
	__esModule: true,
	publishPasskeyReadyHint: jest.fn(async () => false),
}));

const parseDeepLinkMock = parseDeepLink as jest.MockedFunction<typeof parseDeepLink>;

describe('handleAuthAction Auto Auth', () => {
	beforeEach(() => {
		jest.clearAllMocks();
	});

	afterEach(() => {
		jest.restoreAllMocks();
	});

	it.each([
		[true, 'rw', false],
		[true, 'rw', true],
		[true, 'rwe', false],
		[true, 'rwe', true],
		[false, 'rw', false],
		[false, 'rwe', false],
	])(
		'respects the build gate with saved Auto Auth enabled (__DEV__=%s, :%s, device authentication=%s)',
		async (isDev, permission, requireDeviceAuth) => {
			jest.replaceProperty(global as typeof global & { __DEV__: boolean }, '__DEV__', isDev);
			const state: RootState = {
				settings: { ...settings, autoAuth: true, requireDeviceAuth: Boolean(requireDeviceAuth) },
				pubky,
				ui,
				authorizedGrants: { byPubky: {} },
			};
			jest.mocked(getAutoAuthFromStore).mockImplementation(() => getAutoAuth(state));
			jest.mocked(performAuth).mockResolvedValue(ok('success'));
			jest.mocked(syncAuthorizedGrantsAfterAuth).mockResolvedValue(undefined);
			const rawUrl = `pubkyauth://signin_grant?caps=%2Fpriv%2Fexample.app%2F%3A${permission}&relay=https%3A%2F%2Frelay.example.com%2Finbox&secret=auth-secret&cid=example.app&cpk=client-pubky`;
			const authDetails = {
				scheme: 'pubkyauth',
				kind: 'signin_grant',
				url: rawUrl,
				relay: 'https://relay.example.com/inbox',
				secret: 'auth-secret',
				client_id: 'example.app',
				client_public_key: 'client-pubky',
				capabilities: [{ path: '/priv/example.app/', permission }],
			} as const;
			parseDeepLinkMock.mockResolvedValueOnce(
				ok({ ...authDetails, capabilities: [...authDetails.capabilities] }),
			);
			const dispatch = jest.fn();

			const result = await handleAuthAction(
				{
					action: InputAction.Auth,
					params: {
						kind: 'signin_grant',
						relay: authDetails.relay,
						secret: authDetails.secret,
						caps: [`/priv/example.app/:${permission}`],
					},
					rawUrl,
				},
				{ pubky: 'selected-pubky', dispatch },
			);

			expect(result.isOk()).toBe(true);
			if (isDev && !requireDeviceAuth) {
				expect(performAuth).toHaveBeenCalledWith({ pubky: 'selected-pubky', authUrl: rawUrl, dispatch });
				expect(showSheet).not.toHaveBeenCalled();
			} else {
				expect(performAuth).not.toHaveBeenCalled();
				expect(syncAuthorizedGrantsAfterAuth).not.toHaveBeenCalled();
				expect(showSheet).toHaveBeenCalledWith('auth', {
					screen: 'ConfirmAuth',
					params: expect.objectContaining({
						pubky: 'selected-pubky',
						authUrl: rawUrl,
						authDetails,
					}),
				});
			}
		},
	);
});

describe('createConfirmAuthPayload', () => {
	beforeEach(() => {
		jest.clearAllMocks();
	});

	it('parses grant auth URLs with the Pubky deeplink parser', async () => {
		const xCallback = { xSuccess: 'bitkit://auth/success' };
		parseDeepLinkMock.mockResolvedValueOnce(
			ok({
				scheme: 'pubkyauth',
				kind: 'signin_grant',
				url: 'pubkyauth://signin_grant?secret=auth-secret',
				relay: 'wss://relay.example.com',
				secret: 'auth-secret',
				client_id: 'pubky.app',
				client_public_key: 'client-pubky',
				capabilities: [{ path: '/pub/pubky.app/session.json', permission: 'write' }],
				x_success: xCallback.xSuccess,
			}),
		);

		const result = await createConfirmAuthPayload({
			pubky: 'pubky-selected',
			data: {
				action: InputAction.Auth,
				params: {
					relay: 'wss://relay.example.com',
					secret: 'auth-secret',
					kind: 'signin_grant',
					caps: ['/pub/pubky.app/session.json:write'],
					xCallback,
				},
				rawUrl: 'pubkyauth://signin_grant?secret=auth-secret',
			},
		});

		expect(parseDeepLinkMock).toHaveBeenCalledWith('pubkyauth://signin_grant?secret=auth-secret');
		expect(result.isOk()).toBe(true);
		if (result.isOk()) {
			expect(result.value.authDetails).toMatchObject({
				relay: 'wss://relay.example.com',
				secret: 'auth-secret',
				kind: 'signin_grant',
				capabilities: [{ path: '/pub/pubky.app/session.json', permission: 'write' }],
				client_id: 'pubky.app',
				client_public_key: 'client-pubky',
				x_success: xCallback.xSuccess,
			});
			expect(result.value.xCallback).toBe(xCallback);
		}
	});

	it('accepts signed grant auth URLs without a legacy relay secret', async () => {
		const rawUrl =
			'pubkyauth://signin_grant?caps=%2Fpriv%2Fexample.app%2F%3Arwe&relay=https%3A%2F%2Fhttprelay.pubky.app%2Finbox&cid=example.app&cpk=client-pubky&af=v1&epk=ephemeral-public-key';
		parseDeepLinkMock.mockResolvedValueOnce(
			ok({
				scheme: 'pubkyauth',
				kind: 'signin_grant',
				url: rawUrl,
				relay: 'https://httprelay.pubky.app/inbox',
				client_id: 'example.app',
				client_public_key: 'client-pubky',
				approval_format: 'signed_approval_v1',
				ephemeral_public_key: 'ephemeral-public-key',
				capabilities: [{ path: '/priv/example.app/', permission: 'rwe' }],
			}),
		);

		const result = await createConfirmAuthPayload({
			pubky: 'pubky-selected',
			data: {
				action: InputAction.Auth,
				params: {
					relay: 'https://httprelay.pubky.app/inbox',
					kind: 'signin_grant',
					caps: ['/priv/example.app/:rwe'],
				},
				rawUrl,
			},
		});

		expect(result.isOk()).toBe(true);
		if (result.isOk()) {
			expect(result.value.authDetails).toMatchObject({
				approval_format: 'signed_approval_v1',
				ephemeral_public_key: 'ephemeral-public-key',
			});
			expect(result.value.authDetails.secret).toBeUndefined();
		}
	});

	it('rejects non-auth deeplinks', async () => {
		parseDeepLinkMock.mockResolvedValueOnce(
			ok({
				scheme: 'pubkyring',
				kind: 'secret_export',
				url: 'pubkyring://secret_export?secret=secret-value',
				secret: 'secret-value',
			}),
		);

		const result = await createConfirmAuthPayload({
			pubky: 'pubky-selected',
			data: {
				action: InputAction.Auth,
				params: {
					relay: 'wss://relay.example.com',
					secret: 'auth-secret',
					caps: [],
				},
				rawUrl: 'pubkyring://secret_export?secret=secret-value',
			},
		});

		expect(result.isErr()).toBe(true);
		if (result.isErr()) {
			expect(result.error.message).toBe('errors.failedToParseAuth');
		}
	});

	it('returns parser errors', async () => {
		parseDeepLinkMock.mockResolvedValueOnce(err('bad auth url'));

		const result = await createConfirmAuthPayload({
			pubky: 'pubky-selected',
			data: {
				action: InputAction.Auth,
				params: {
					relay: 'wss://relay.example.com',
					secret: 'auth-secret',
					caps: [],
				},
				rawUrl: 'not-auth',
			},
		});

		expect(result.isErr()).toBe(true);
		if (result.isErr()) {
			expect(result.error.message).toBe('bad auth url');
		}
	});
});

describe('expected signer (spk)', () => {
	const USER = '8um71us3fyw6h8wbcxb5ar3rwusy1a6u49956ikzojg3gcwd1dty';
	const OTHER = '5jsjx1o6fzu6aeeo697r3i5rx15zq41kikcye8wtwdqm4nb4tryo';
	const rawUrl = `pubkyauth://signin_grant?caps=%2Fpub%2Fpubky.app%2F%3Arw&relay=https%3A%2F%2Frelay.example.com%2Finbox&secret=auth-secret&cid=pubky.app&cpk=client-pubky&spk=${USER}`;
	const data = {
		action: InputAction.Auth as const,
		params: {
			kind: 'signin_grant' as const,
			relay: 'https://relay.example.com/inbox',
			secret: 'auth-secret',
			caps: ['/pub/pubky.app/:rw'],
			expectedSigner: USER,
		},
		rawUrl,
	};

	beforeEach(() => {
		jest.clearAllMocks();
		parseDeepLinkMock.mockResolvedValue(
			ok({
				scheme: 'pubkyauth',
				kind: 'signin_grant',
				url: rawUrl,
				relay: 'https://relay.example.com/inbox',
				secret: 'auth-secret',
				client_id: 'pubky.app',
				client_public_key: 'client-pubky',
				capabilities: [{ path: '/pub/pubky.app/', permission: 'rw' }],
			}),
		);
	});

	it('refuses a request for another pubky before building the approval', async () => {
		const result = await createConfirmAuthPayload({ data, pubky: OTHER });

		expect(result.isErr()).toBe(true);
		if (result.isErr()) {
			expect(result.error.message).toBe('auth.expectedSignerMismatch');
		}
		expect(parseDeepLinkMock).not.toHaveBeenCalled();
	});

	it('refuses when the URL to be signed names a different pubky than was checked', async () => {
		for (const [expectedSigner, url] of [
			[undefined, rawUrl],
			[USER, rawUrl.replace(USER, OTHER)],
			[USER, `${rawUrl}&spk=${USER}`],
		] as const) {
			const result = await createConfirmAuthPayload({
				data: { ...data, params: { ...data.params, expectedSigner }, rawUrl: url },
				pubky: USER,
			});
			expect(result.isErr()).toBe(true);
			if (result.isErr()) {
				expect(result.error.message).toBe('errors.failedToParseAuth');
			}
		}
		expect(parseDeepLinkMock).not.toHaveBeenCalled();
	});

	it('accepts the expected pubky whatever prefix Ring stores it with', async () => {
		for (const stored of [USER, `pk:${USER}`, `pubky${USER}`]) {
			const result = await createConfirmAuthPayload({ data, pubky: stored });
			expect(result.isOk()).toBe(true);
			if (result.isOk()) {
				expect(result.value.pubky).toBe(stored);
			}
		}
	});

	it('passes the validated pubky to the approval screen', async () => {
		jest.mocked(getAutoAuthFromStore).mockReturnValue(false);
		await handleAuthAction(data, { pubky: USER, dispatch: jest.fn(), isDeeplink: true });

		expect(showSheet).toHaveBeenCalledWith('auth', {
			screen: 'ConfirmAuth',
			params: expect.objectContaining({ pubky: USER, isDeeplink: true }),
		});
	});

	it('publishes the passkey-ready hint after Auto Auth succeeds without blocking on hint failure', async () => {
		jest.mocked(getAutoAuthFromStore).mockReturnValue(true);
		jest.mocked(performAuth).mockResolvedValueOnce(ok('success'));
		jest.mocked(syncAuthorizedGrantsAfterAuth).mockResolvedValueOnce(undefined);
		jest.mocked(publishPasskeyReadyHint).mockRejectedValueOnce(new Error('hint timeout'));

		const result = await handleAuthAction(data, {
			pubky: USER,
			dispatch: jest.fn(),
			isDeeplink: true,
		});

		expect(result.isOk()).toBe(true);
		expect(publishPasskeyReadyHint).toHaveBeenCalledWith({
			authUrl: rawUrl,
			isDeeplink: true,
		});
	});

	it('never signs with another pubky, even with Auto Auth on', async () => {
		jest.mocked(getAutoAuthFromStore).mockReturnValue(true);

		const result = await handleAuthAction(data, { pubky: OTHER, dispatch: jest.fn() });

		expect(result.isErr()).toBe(true);
		expect(performAuth).not.toHaveBeenCalled();
		expect(showSheet).not.toHaveBeenCalled();
		expect(showToast).toHaveBeenCalledWith(
			expect.objectContaining({ type: 'error', description: 'auth.expectedSignerMismatch' }),
		);
	});
});

describe('parent-grant review', () => {
	const rawUrl = 'pubkyauth://parent_grant?request=holder';
	const data = {
		action: InputAction.Auth as const,
		params: { kind: 'parent_grant' as const, relay: 'https://relay.example', caps: ['/pub/:rw'] },
		rawUrl,
	};
	beforeEach(() => {
		jest.clearAllMocks();
		jest.mocked(getAutoAuthFromStore).mockReturnValue(true);
		jest.mocked(isParentGrantPending).mockReturnValue(false);
		parseDeepLinkMock.mockResolvedValue(
			ok({
				scheme: 'pubkyauth',
				url: rawUrl,
				kind: 'parent_grant',
				relay: data.params.relay,
				client_id: 'accounts',
				client_public_key: 'holder',
				ephemeral_public_key: 'recipient',
				capabilities: [{ path: '/pub/', permission: 'rw' }],
			}),
		);
	});
	it('requires confirmation even with Auto Auth enabled', async () => {
		jest.mocked(grantDelegationSupport).mockResolvedValue(ok('supported'));
		const result = await handleAuthAction(data, { pubky: 'selected-pubky', dispatch: jest.fn() });
		expect(result.isOk()).toBe(true);
		expect(grantDelegationSupport).toHaveBeenCalledWith('selected-pubky');
		expect(showSheet).toHaveBeenCalledWith('auth', expect.objectContaining({ screen: 'ConfirmAuth' }));
		expect(performAuth).not.toHaveBeenCalled();
	});
	it.each(['supported', 'unknown'] as const)(
		'ignores a late %s result after a newer sign-in opens',
		async support => {
			let finishCheck!: (value: Awaited<ReturnType<typeof grantDelegationSupport>>) => void;
			jest.mocked(grantDelegationSupport).mockReturnValueOnce(
				new Promise(resolve => {
					finishCheck = resolve;
				}),
			);
			jest.mocked(getAutoAuthFromStore).mockReturnValue(false);
			const context = { pubky: 'selected-pubky', isDeeplink: true, dispatch: jest.fn() };
			const parentReview = handleAuthAction(data, context);
			await Promise.resolve();
			expect(grantDelegationSupport).toHaveBeenCalledTimes(1);

			const nextUrl = 'pubkyauth://signin_grant?secret=second';
			parseDeepLinkMock.mockResolvedValueOnce(
				ok({
					scheme: 'pubkyauth',
					kind: 'signin_grant',
					url: nextUrl,
					relay: data.params.relay,
					secret: 'second',
				}),
			);
			await handleAuthAction(
				{
					action: InputAction.Auth,
					params: { ...data.params, kind: 'signin_grant', secret: 'second' },
					rawUrl: nextUrl,
				},
				context,
			);
			expect(showSheet).toHaveBeenCalledWith('auth', {
				screen: 'ConfirmAuth',
				params: expect.objectContaining({ authUrl: nextUrl }),
			});
			finishCheck(ok(support));
			const superseded = await parentReview;
			expect(superseded.isOk() && superseded.value).toBe('superseded');
			expect(showSheet).toHaveBeenCalledTimes(1);
			expect(showToast).not.toHaveBeenCalled();
			expect(performAuth).not.toHaveBeenCalled();
		},
	);
	it.each([false, true])(
		'defers a validated link until revocation closes (superseded=%s)',
		async superseded => {
			const home = { name: 'Home' };
			const getState = navigationRef.getRootState as jest.Mock;
			const addListener = navigationRef.addListener as jest.Mock;
			const unsubscribe = jest.fn();
			addListener.mockReturnValueOnce(unsubscribe);
			jest.mocked(grantDelegationSupport).mockImplementationOnce(async () => {
				getState.mockReturnValue({ index: 1, routes: [home, { name: 'RevokeGrantSheet' }] });
				return ok('supported' as const);
			});
			const review = handleAuthAction(data, {
				pubky: 'selected-pubky',
				dispatch: jest.fn(),
				isDeeplink: true,
			});
			await new Promise(resolve => setImmediate(resolve));
			expect(navigationRef.dispatch).not.toHaveBeenCalled();
			if (superseded) beginAuthReview();

			const closed = { index: 0, routes: [home] };
			getState.mockReturnValue(closed);
			expect(addListener).toHaveBeenCalledWith('state', expect.any(Function));
			const [, onStateChange] = addListener.mock.calls[0];
			onStateChange({ data: { state: closed } });
			const result = await review;
			expect(unsubscribe).toHaveBeenCalled();
			if (superseded) {
				expect(result.isOk() && result.value).toBe('superseded');
				expect(navigationRef.dispatch).not.toHaveBeenCalled();
				return;
			}
			expect(result.isOk()).toBe(true);
			expect(navigationRef.dispatch).toHaveBeenCalledTimes(1);
			expect(showSheet).toHaveBeenCalledWith('auth', {
				screen: 'ConfirmAuth',
				params: expect.objectContaining({ authUrl: rawUrl, pubky: 'selected-pubky', isDeeplink: true }),
			});
		},
	);
	it('rejects a repeated URL before awaiting the native parser', async () => {
		jest.mocked(isParentGrantPending).mockReturnValue(true);
		jest.mocked(grantDelegationSupport).mockResolvedValue(ok('supported'));
		const review = handleAuthAction(data, { pubky: 'selected-pubky', dispatch: jest.fn() });
		jest.mocked(isParentGrantPending).mockReturnValue(false);

		const result = await review;
		expect(result.isErr() && result.error.message).toBe('auth.parentApprovalInProgress');
		expect(parseDeepLinkMock).not.toHaveBeenCalled();
		expect(grantDelegationSupport).not.toHaveBeenCalled();
		expect(showSheet).not.toHaveBeenCalled();
	});
	it.each([
		{ timing: 'finishes', alreadyPending: true },
		{ timing: 'starts', alreadyPending: false },
	])('rejects a duplicate if delivery $timing during support lookup', async ({ alreadyPending }) => {
		jest.mocked(grantDelegationSupport).mockImplementation(async () => {
			jest.mocked(isParentGrantPending).mockReturnValue(!alreadyPending);
			return ok('supported' as const);
		});
		const review = handleAuthAction(data, { pubky: 'selected-pubky', dispatch: jest.fn() });
		// The native parser has started, but the support lookup hasn't.
		jest.mocked(isParentGrantPending).mockReturnValue(alreadyPending);
		const result = await review;
		expect(result.isErr() && result.error.message).toBe('auth.parentApprovalInProgress');
		expect(isParentGrantPending).toHaveBeenCalledWith(rawUrl);
		expect(grantDelegationSupport).toHaveBeenCalledTimes(alreadyPending ? 0 : 1);
		expect(showSheet).not.toHaveBeenCalled();
		expect(performAuth).not.toHaveBeenCalled();
	});
	it.each([ok('unsupported' as const), ok('unknown' as const), err<never>('offline')])(
		'requires confirmed homeserver support',
		async support => {
			jest.mocked(grantDelegationSupport).mockResolvedValue(support);
			expect((await handleAuthAction(data, { pubky: 'selected-pubky', dispatch: jest.fn() })).isErr()).toBe(
				true,
			);
			expect(showSheet).not.toHaveBeenCalled();
			expect(performAuth).not.toHaveBeenCalled();
		},
	);
});
