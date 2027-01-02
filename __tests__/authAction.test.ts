import { ok, err } from '@synonymdev/result';
import { grantDelegationSupport, parseDeepLink } from '@synonymdev/react-native-pubky';
import { canSkipAuthReview, createConfirmAuthPayload, handleAuthAction } from '../src/utils/actions/authAction';
import { beginAuthReview } from '../src/utils/authReview';
import { isManagedHere, showResult } from '../src/utils/dispatch';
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

jest.mock('../src/utils/dispatch.ts', () => ({
	...jest.requireActual('../src/utils/dispatch.ts'),
	showResult: jest.fn(),
	isManagedHere: jest.fn(async () => true),
}));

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

	it.each([
		['/priv/', true],
		['/priv/example.app/', undefined],
	])('carries the warning of a request for %s to the sheet', async (path, warns) => {
		const rawUrl = 'pubkyauth://signin_grant?secret=auth-secret';
		parseDeepLinkMock.mockResolvedValueOnce(
			ok({
				scheme: 'pubkyauth',
				kind: 'signin_grant',
				url: rawUrl,
				relay: 'wss://relay.example.com',
				secret: 'auth-secret',
				client_id: 'example.app',
				client_public_key: 'client-pubky',
				capabilities: [{ path, permission: 'rw' }],
			}),
		);
		const data = {
			action: InputAction.Auth as const,
			params: { relay: 'wss://relay.example.com', secret: 'auth-secret', caps: [`${path}:rw`] },
			rawUrl,
		};

		await handleAuthAction(data, { pubky: 'selected-pubky', dispatch: jest.fn() });

		expect(isManagedHere).toHaveBeenCalledTimes(warns ? 1 : 0);
		const [, sheet] = jest.mocked(showSheet).mock.calls[0];
		expect((sheet as { params: { managementWarning?: boolean } }).params.managementWarning).toBe(warns);
	});

	describe('of a parent grant', () => {
		const rawUrl = 'pubkyauth://parent_grant?request=reviewed';
		const data = {
			action: InputAction.Auth as const,
			params: { relay: 'https://relay.example/inbox', caps: ['/pub/:rw'] },
			rawUrl,
		};
		const pending = jest.mocked(isParentGrantPending);
		beforeEach(() => {
			parseDeepLinkMock.mockResolvedValueOnce(
				ok({
					scheme: 'pubkyauth',
					kind: 'parent_grant',
					url: rawUrl,
					client_id: 'accounts.example',
					client_public_key: 'holder-public-key',
					ephemeral_public_key: 'approval-recipient',
					relay: 'https://relay.example/inbox',
					capabilities: [{ path: '/pub/', permission: 'rw' }],
				}),
			);
			jest.mocked(grantDelegationSupport).mockResolvedValue(ok('supported'));
		});
		afterEach(() => {
			pending.mockReset().mockReturnValue(false);
			jest.mocked(grantDelegationSupport).mockReset();
			jest.mocked(isManagedHere).mockReset().mockResolvedValue(true);
		});

		it('goes by who manages the pubky once the homeserver was asked', async () => {
			jest.mocked(isManagedHere).mockResolvedValue(false);
			jest.mocked(grantDelegationSupport).mockImplementationOnce(async () => {
				jest.mocked(isManagedHere).mockResolvedValue(true);
				return ok('supported');
			});

			const payload = await createConfirmAuthPayload({ data, pubky: 'selected-pubky' });

			expect(payload.isOk() && payload.value.managementWarning).toBe(true);
		});

		it('is refused when a delivery starts while Ring looks up who manages the pubky', async () => {
			jest.mocked(isManagedHere).mockImplementationOnce(async () => {
				pending.mockReturnValue(true);
				return true;
			});

			const payload = await createConfirmAuthPayload({ data, pubky: 'selected-pubky' });

			expect(payload.isErr() && payload.error.message).toBe('auth.parentApprovalInProgress');
		});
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

	it.each([
		['pubky.ring.dispatch-signer', ''],
		['pubky.ring.dispatch-signer', '&x-pubky-dispatch-request=e30'],
		['dispatch-app:ybndrfg8ejkmcpqxot1uwisza3', ''],
	])(
		'refuses an app that Authorized Apps would take for something else (%s%s)',
		async (clientId, request) => {
			const relay = 'https://relay.example.com/inbox';
			const rawUrl = `pubkyauth://signin_grant?cid=${clientId}&caps=/:rw&secret=auth-secret&relay=${relay}${request}`;
			parseDeepLinkMock.mockResolvedValueOnce(
				ok({
					scheme: 'pubkyauth',
					kind: 'signin_grant',
					url: rawUrl,
					relay,
					secret: 'auth-secret',
					client_id: clientId,
					client_public_key: 'client-pubky',
					capabilities: [{ path: '/', permission: 'rw' }],
				}),
			);

			const result = await createConfirmAuthPayload({
				pubky: 'pubky-selected',
				data: {
					action: InputAction.Auth,
					params: { relay, secret: 'auth-secret', kind: 'signin_grant', caps: ['/:rw'] },
					rawUrl,
				},
			});

			expect(result.isErr() && result.error.message).toBe('auth.dispatchRefused.any');
		},
	);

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

	it('says a Paykit approval for the same link is already running', async () => {
		const dispatchUrl = `${rawUrl}&x-pubky-dispatch-request=e30`;
		jest.mocked(isParentGrantPending).mockReturnValueOnce(true);
		const result = await createConfirmAuthPayload({ data: { ...data, rawUrl: dispatchUrl }, pubky: USER });

		expect(!result.isOk() && result.error.message).toBe('auth.dispatchApprovalInProgress');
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

	it.each([
		['success', ok('success')],
		['error', err<string>('offline')],
	])('has the messages of the signer wait for the result of Auto Auth: %s', async (type, result) => {
		jest.mocked(getAutoAuthFromStore).mockReturnValue(true);
		jest.mocked(performAuth).mockResolvedValueOnce(result);
		jest.mocked(syncAuthorizedGrantsAfterAuth).mockResolvedValueOnce(undefined);
		jest.mocked(publishPasskeyReadyHint).mockResolvedValueOnce(false);
		await handleAuthAction(data, { pubky: USER, dispatch: jest.fn() });
		expect(jest.mocked(showResult).mock.calls).toEqual([[expect.objectContaining({ type })]]);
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
	const context = { pubky: 'selected-pubky', dispatch: jest.fn(), isDeeplink: true };
	beforeEach(() => {
		jest.clearAllMocks();
		jest.mocked(getAutoAuthFromStore).mockReturnValue(true);
		jest.mocked(grantDelegationSupport).mockResolvedValue(ok('supported'));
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
		const result = await handleAuthAction(data, context);
		expect(result.isOk()).toBe(true);
		expect(grantDelegationSupport).toHaveBeenCalledWith('selected-pubky');
		expect(showSheet).toHaveBeenCalledWith('auth', expect.objectContaining({ screen: 'ConfirmAuth' }));
		expect(performAuth).not.toHaveBeenCalled();
	});
	it.each(['supported', 'unknown'] as const)(
		'ignores a late %s result after a newer review starts',
		async support => {
			jest.mocked(grantDelegationSupport).mockImplementationOnce(async () => {
				beginAuthReview();
				return ok(support);
			});
			const superseded = await handleAuthAction(data, context);
			expect(superseded.isOk() && superseded.value).toBe('superseded');
			expect(showSheet).not.toHaveBeenCalled();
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
			const review = handleAuthAction(data, context);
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
	it.each(['arrival', 'parsing', 'support lookup'])('rejects a duplicate pending at %s', async phase => {
		const pending = jest.mocked(isParentGrantPending);
		jest.mocked(grantDelegationSupport).mockImplementation(async () => {
			pending.mockReturnValue(phase === 'support lookup');
			return ok('supported' as const);
		});
		pending.mockReturnValue(phase === 'arrival');
		const review = handleAuthAction(data, context);
		pending.mockReturnValue(phase === 'parsing');
		const result = await review;
		expect(result.isErr() && result.error.message).toBe('auth.parentApprovalInProgress');
		expect(pending).toHaveBeenCalledWith(rawUrl);
		expect(parseDeepLinkMock).toHaveBeenCalledTimes(phase === 'arrival' ? 0 : 1);
		expect(grantDelegationSupport).toHaveBeenCalledTimes(phase === 'support lookup' ? 1 : 0);
		expect(showSheet).not.toHaveBeenCalled();
		expect(performAuth).not.toHaveBeenCalled();
	});
	it.each([ok('unsupported' as const), ok('unknown' as const), err<never>('offline')])(
		'requires confirmed homeserver support',
		async support => {
			jest.mocked(grantDelegationSupport).mockResolvedValue(support);
			expect((await handleAuthAction(data, context)).isErr()).toBe(true);
			expect(showSheet).not.toHaveBeenCalled();
			expect(performAuth).not.toHaveBeenCalled();
		},
	);
});

describe('canSkipAuthReview', () => {
	it('always reviews a Paykit enrollment, even with Auto Auth on', () => {
		jest.mocked(getAutoAuthFromStore).mockReturnValue(true);
		const plain = 'pubkyauth://signin_grant?caps=/pub/app/:rw';
		expect(canSkipAuthReview('signin_grant', plain)).toBe(true);
		expect(canSkipAuthReview('signin_grant', `${plain}&x-pubky-dispatch-request=e30`)).toBe(false);
		expect(canSkipAuthReview('signin_grant', `pubkyring://signin_grant?x-pubky-dispatch-request=e30`)).toBe(false);
		expect(canSkipAuthReview('parent_grant', plain)).toBe(false);
	});
});
