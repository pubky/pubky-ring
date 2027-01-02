import { err, ok, type Result } from '@synonymdev/result';
import * as ReactNativePubky from '@synonymdev/react-native-pubky';
import { PubkyError } from '@synonymdev/react-native-pubky';
import { getGrantError } from '../src/utils/grantError.ts';
import { getSessionSecret, resetSessionSecret, setSessionSecret } from '../src/utils/keychain.ts';
import { getPubkyDataFromStore } from '../src/utils/store-helpers.ts';
import { listAuthorizedGrants, revokeAuthorizedGrant } from '../src/utils/pubky.ts';
import { PRODUCTION_HOMESERVER, STAGING_HOMESERVER } from '../src/utils/constants';

jest.mock('@synonymdev/react-native-pubky', () => ({
	...jest.requireActual('@synonymdev/react-native-pubky'),
	getHomeserver: jest.fn(),
	listGrants: jest.fn(),
	revokeGrant: jest.fn(),
	revalidateSession: jest.fn(),
	signIn: jest.fn(),
}));

const mockIsSignerBusy = jest.fn();
jest.mock('../src/utils/dispatch.ts', () => ({
	...jest.requireActual('../src/utils/dispatch.ts'),
	isSignerBusy: (pubky: string) => mockIsSignerBusy(pubky),
}));

jest.mock('uuid', () => ({
	__esModule: true,
	v5: jest.fn(() => 'new-root-session'),
}));

jest.mock('../src/i18n', () => ({
	__esModule: true,
	default: {
		t: (key: string) => key,
	},
}));

jest.mock('../src/utils/keychain.ts', () => ({
	getPubkySigningSecret: jest.fn(async () => {
		const { ok: resultOk } = require('@synonymdev/result');
		return resultOk('identity-secret');
	}),
	getSessionSecret: jest.fn(),
	resetSessionSecret: jest.fn(),
	setSessionSecret: jest.fn(),
}));

jest.mock('../src/utils/store-helpers.ts', () => ({
	getPubkyDataFromStore: jest.fn(),
}));

jest.mock('../src/utils/helpers.ts', () => ({
	checkNetworkConnection: jest.fn(async () => true),
}));

jest.mock('@synonymdev/react-native-toast', () => ({
	showToast: jest.fn(),
}));

jest.mock('../src/store/slices/pubkysSlice.ts', () => ({
	addProcessing: jest.fn(payload => ({ type: 'pubky/addProcessing', payload })),
	addPubky: jest.fn(payload => ({ type: 'pubky/addPubky', payload })),
	addSession: jest.fn(payload => ({ type: 'pubky/addSession', payload })),
	removeProcessing: jest.fn(payload => ({ type: 'pubky/removeProcessing', payload })),
	removePubky: jest.fn(payload => ({ type: 'pubky/removePubky', payload })),
	removeSession: jest.fn(payload => ({ type: 'pubky/removeSession', payload })),
	setHomeserver: jest.fn(payload => ({ type: 'pubky/setHomeserver', payload })),
	setPubkyData: jest.fn(payload => ({ type: 'pubky/setPubkyData', payload })),
	setSignedUp: jest.fn(payload => ({ type: 'pubky/setSignedUp', payload })),
}));

const getSessionSecretMock = getSessionSecret as jest.MockedFunction<typeof getSessionSecret>;
const resetSessionSecretMock = resetSessionSecret as jest.MockedFunction<typeof resetSessionSecret>;
const setSessionSecretMock = setSessionSecret as jest.MockedFunction<typeof setSessionSecret>;
const getPubkyDataFromStoreMock = getPubkyDataFromStore as jest.MockedFunction<typeof getPubkyDataFromStore>;
const {
	listGrants: mockListGrants,
	revokeGrant: mockRevokeGrant,
	revalidateSession: mockRevalidateSession,
	signIn: mockSignIn,
} = ReactNativePubky as unknown as {
	listGrants: jest.Mock;
	revokeGrant: jest.Mock;
	revalidateSession: jest.Mock;
	signIn: jest.Mock;
};

const thirdPartyGrant = {
	grant_id: 'third-party-grant',
	client_id: 'example.app',
	capabilities: '/pub/example.app/:rw',
	issued_at: 1_700_000_000,
	expires_at: 1_800_000_000,
};

const rootSession = {
	id: 'root-session',
	grant_id: 'current-ring-grant',
	homeserver: PRODUCTION_HOMESERVER,
	capabilities: ['/:rw'],
	created_at: 1,
};
const mockGetHomeserver = jest.mocked(ReactNativePubky.getHomeserver);

describe('grant management', () => {
	beforeEach(() => {
		jest.clearAllMocks();
		mockListGrants.mockReset();
		mockRevalidateSession.mockReset();
		mockSignIn.mockReset();
		mockGetHomeserver.mockResolvedValue(ok(PRODUCTION_HOMESERVER));
		getPubkyDataFromStoreMock.mockReturnValue({
			signedUp: true,
			homeserver: PRODUCTION_HOMESERVER,
			sessions: [rootSession],
		} as ReturnType<typeof getPubkyDataFromStore>);
		getSessionSecretMock.mockResolvedValue(ok('root-grant-secret'));
		resetSessionSecretMock.mockResolvedValue(ok(true));
		setSessionSecretMock.mockResolvedValue(ok('replacement-grant-secret'));
		mockRevalidateSession.mockResolvedValue(ok({ grant_id: 'current-ring-grant' }));
		mockRevokeGrant.mockResolvedValue(ok('Grant revoked'));
		mockSignIn.mockResolvedValue(err('unexpected sign-in'));
		mockIsSignerBusy.mockReturnValue(false);
	});

	describe('a sign-in of the Dispatch signer', () => {
		const minutesAgo = (minutes: number): number => Math.floor(Date.now() / 1000) - minutes * 60;
		const leftBehind = {
			...thirdPartyGrant,
			grant_id: 'left-behind',
			client_id: 'pubky.ring.dispatch-signer',
			capabilities: '/:rw',
			issued_at: minutesAgo(11),
		};
		const inUse = { ...leftBehind, grant_id: 'in-use', issued_at: minutesAgo(1) };
		const list = async (): Promise<string[] | undefined> => {
			const result = await listAuthorizedGrants({ pubky: 'user-pubky', dispatch: jest.fn() });
			return result.isOk() ? result.value.grants.map(grant => grant.grant_id) : undefined;
		};

		it('is never listed, and ended once no call can use it any more', async () => {
			mockListGrants.mockResolvedValue(ok([leftBehind, thirdPartyGrant, inUse]));
			expect(await list()).toEqual(['third-party-grant']);
			expect(mockRevokeGrant.mock.calls).toEqual([['root-grant-secret', 'left-behind']]);
		});

		it('is not ended while this Ring signs, however long that takes', async () => {
			mockIsSignerBusy.mockReturnValue(true);
			mockListGrants.mockResolvedValue(ok([leftBehind]));
			expect(await list()).toEqual([]);
			expect(mockIsSignerBusy).toHaveBeenCalledWith('user-pubky');
			expect(mockRevokeGrant).not.toHaveBeenCalled();
		});

		it('is not listed either when it cannot be ended, and that hides no app', async () => {
			mockRevokeGrant.mockRejectedValue(new Error('offline'));
			mockListGrants.mockResolvedValue(ok([leftBehind, thirdPartyGrant]));
			expect(await list()).toEqual(['third-party-grant']);
		});

		it('is not taken for an app of a parent grant, whose holder can call it so', async () => {
			mockListGrants.mockResolvedValue(ok([{ ...leftBehind, kind: 'child', parent_id: 'third-party-grant' }]));
			expect(await list()).toEqual(['left-behind']);
			expect(mockRevokeGrant).not.toHaveBeenCalled();
		});

		it('is not taken for an app that only calls itself so', async () => {
			mockListGrants.mockResolvedValue(ok([{ ...leftBehind, capabilities: '/pub/example.app/:rw' }]));
			expect(await list()).toEqual(['left-behind']);
			expect(mockRevokeGrant).not.toHaveBeenCalled();
		});

		it('is handled the same after a new sign-in of Ring', async () => {
			getPubkyDataFromStoreMock.mockReturnValue({
				signedUp: true,
				homeserver: PRODUCTION_HOMESERVER,
				sessions: [],
			} as unknown as ReturnType<typeof getPubkyDataFromStore>);
			mockSignIn.mockResolvedValueOnce(
				ok({
					grant_id: 'new-ring-grant',
					grant_secret: 'new-secret',
					homeserver: PRODUCTION_HOMESERVER,
					capabilities: ['/:rw'],
				}),
			);
			mockListGrants.mockResolvedValue(ok([leftBehind, thirdPartyGrant]));
			expect(await list()).toEqual(['third-party-grant']);
			expect(mockRevokeGrant.mock.calls).toEqual([['new-secret', 'left-behind']]);
		});
	});

	it('excludes every grant backed by a local Ring session', async () => {
		getPubkyDataFromStoreMock.mockReturnValue({
			signedUp: true,
			homeserver: PRODUCTION_HOMESERVER,
			sessions: [
				rootSession,
				{ id: 'old-session', grant_id: 'old-local-ring-grant', capabilities: ['/:rw'], created_at: 2 },
			],
		} as ReturnType<typeof getPubkyDataFromStore>);
		mockListGrants.mockResolvedValue(
			ok([
				thirdPartyGrant,
				{ ...thirdPartyGrant, grant_id: 'current-ring-grant', client_id: 'app.pubkyring' },
				{ ...thirdPartyGrant, grant_id: 'old-local-ring-grant', client_id: 'app.pubkyring' },
				{ ...thirdPartyGrant, grant_id: 'other-device-ring-grant', client_id: 'app.pubkyring' },
			]),
		);

		const result = await listAuthorizedGrants({ pubky: 'user-pubky', dispatch: jest.fn() });

		expect(result.isOk()).toBe(true);
		if (result.isOk()) {
			expect(result.value).toEqual({
				grants: [
					thirdPartyGrant,
					{ ...thirdPartyGrant, grant_id: 'other-device-ring-grant', client_id: 'app.pubkyring' },
				],
				sessionId: 'root-session',
			});
		}
		expect(mockListGrants).toHaveBeenCalledWith('root-grant-secret');
		expect(mockRevalidateSession).not.toHaveBeenCalled();
	});

	it('does not use a cleanup-only grant as the active management session', async () => {
		getPubkyDataFromStoreMock.mockReturnValue({
			signedUp: true,
			homeserver: PRODUCTION_HOMESERVER,
			sessions: [
				{ ...rootSession, id: 'pending', grant_id: 'pending-grant', cleanupOnly: true },
				rootSession,
			],
		} as ReturnType<typeof getPubkyDataFromStore>);
		mockListGrants.mockResolvedValue(
			ok([thirdPartyGrant, { ...thirdPartyGrant, grant_id: 'pending-grant' }]),
		);
		const result = await listAuthorizedGrants({ pubky: 'user-pubky', dispatch: jest.fn() });
		expect(result.isOk()).toBe(true);
		expect(getSessionSecretMock).toHaveBeenCalledTimes(1);
		expect(getSessionSecretMock).toHaveBeenCalledWith({ pubky: 'user-pubky', sessionId: 'root-session' });
		if (result.isOk()) expect(result.value.grants).toEqual([thirdPartyGrant]);
	});

	it('reuses the mapped server’s session after another device switches servers', async () => {
		mockGetHomeserver.mockResolvedValue(ok(STAGING_HOMESERVER));
		getPubkyDataFromStoreMock.mockReturnValue({
			signedUp: true,
			homeserver: PRODUCTION_HOMESERVER,
			sessions: [
				rootSession,
				{ ...rootSession, id: 'current-B', grant_id: 'ring-B', homeserver: STAGING_HOMESERVER },
			],
		} as ReturnType<typeof getPubkyDataFromStore>);
		mockListGrants.mockResolvedValue(ok([thirdPartyGrant]));
		const dispatch = jest.fn();
		const result = await listAuthorizedGrants({ pubky: 'user-pubky', dispatch });
		expect(result.isOk()).toBe(true);
		expect(getSessionSecretMock).toHaveBeenCalledTimes(1);
		expect(getSessionSecretMock).toHaveBeenCalledWith({ pubky: 'user-pubky', sessionId: 'current-B' });
		expect(dispatch).toHaveBeenCalledWith({
			type: 'pubky/setPubkyData',
			payload: {
				pubky: 'user-pubky',
				data: { homeserver: STAGING_HOMESERVER, lastKnownHomeserver: STAGING_HOMESERVER },
			},
		});
		expect(mockSignIn).not.toHaveBeenCalled();
	});

	it('returns a lookup error without listing stale grants or signing in', async () => {
		mockGetHomeserver.mockResolvedValue(err('Lookup failed'));
		const result = await listAuthorizedGrants({ pubky: 'user-pubky', dispatch: jest.fn() });
		expect(result.isErr() && result.error.message).toBe('Lookup failed');
		expect(mockListGrants).not.toHaveBeenCalled();
		expect(mockSignIn).not.toHaveBeenCalled();
	});

	it('does not create a replacement Ring grant when a stored session cannot list grants', async () => {
		mockListGrants.mockResolvedValue(err('Offline'));
		const dispatch = jest.fn();

		const result = await listAuthorizedGrants({ pubky: 'user-pubky', dispatch });

		expect(result.isErr()).toBe(true);
		expect(mockRevalidateSession).toHaveBeenCalledWith('root-grant-secret');
		expect(resetSessionSecretMock).not.toHaveBeenCalled();
		expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'pubky/removeSession' }));
		expect(mockSignIn).not.toHaveBeenCalled();
	});

	it('preserves stored session metadata when Keychain access fails', async () => {
		getSessionSecretMock.mockResolvedValueOnce(err('Keychain unavailable'));
		const dispatch = jest.fn();

		const result = await listAuthorizedGrants({ pubky: 'user-pubky', dispatch });

		expect(result.isErr()).toBe(true);
		expect(resetSessionSecretMock).not.toHaveBeenCalled();
		expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'pubky/removeSession' }));
		expect(mockSignIn).not.toHaveBeenCalled();
	});

	it('replaces a stored management session after confirming it was revoked', async () => {
		mockListGrants
			.mockResolvedValueOnce(err('Failed to list grants: unauthorized'))
			.mockResolvedValueOnce(
				ok([
					thirdPartyGrant,
					{ ...thirdPartyGrant, grant_id: 'replacement-ring-grant', client_id: 'app.pubkyring' },
				]),
			);
		mockRevalidateSession.mockResolvedValueOnce(err('Session is no longer valid (expired or invalidated)'));
		mockSignIn.mockResolvedValueOnce(
			ok({
				grant_secret: 'replacement-grant-secret',
				grant_id: 'replacement-ring-grant',
				capabilities: ['/:rw'],
			}),
		);
		const dispatch = jest.fn();

		const result = await listAuthorizedGrants({ pubky: 'user-pubky', dispatch });

		expect(result.isOk()).toBe(true);
		if (result.isOk()) {
			expect(result.value).toEqual({
				grants: [thirdPartyGrant],
				sessionId: 'new-root-session',
			});
		}
		expect(resetSessionSecretMock).toHaveBeenCalledWith({
			pubky: 'user-pubky',
			sessionId: 'root-session',
		});
		expect(dispatch).toHaveBeenCalledWith({
			type: 'pubky/removeSession',
			payload: { pubky: 'user-pubky', sessionId: 'root-session' },
		});
		expect(mockSignIn).toHaveBeenCalled();
		expect(setSessionSecretMock).toHaveBeenCalledWith({
			pubky: 'user-pubky',
			sessionId: 'new-root-session',
			sessionSecret: 'replacement-grant-secret',
		});
	});

	it('preserves the stored session and surfaces the clock error when listGrants returns a typed 401 PoP skew error', async () => {
		mockListGrants.mockResolvedValueOnce(
			err(
				new PubkyError('Invalid PoP proof: PoP timestamp out of range', {
					kind: 'server',
					status: 401,
					operation: 'listGrants',
				}),
			),
		);
		const dispatch = jest.fn();

		const result = await listAuthorizedGrants({ pubky: 'user-pubky', dispatch });

		expect(result.isErr()).toBe(true);
		if (result.isErr()) {
			expect(result.error.message).toBe('auth.dispatchPending.clock');
			expect(getGrantError(result.error, 'Failed to load', 'grants.paykitUnavailable')).toBe(
				'auth.dispatchPending.clock',
			);
		}
		expect(mockRevalidateSession).not.toHaveBeenCalled();
		expect(resetSessionSecretMock).not.toHaveBeenCalled();
		expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'pubky/removeSession' }));
		expect(mockSignIn).not.toHaveBeenCalled();
	});

	it('surfaces the clock error when listGrants returns a typed 401 PoP skew error after a fresh sign-in', async () => {
		getPubkyDataFromStoreMock.mockReturnValue({
			signedUp: true,
			homeserver: PRODUCTION_HOMESERVER,
			sessions: [],
		} as unknown as ReturnType<typeof getPubkyDataFromStore>);
		mockSignIn.mockResolvedValueOnce(
			ok({
				grant_id: 'new-ring-grant',
				grant_secret: 'new-secret',
				homeserver: PRODUCTION_HOMESERVER,
				capabilities: ['/:rw'],
			}),
		);
		mockListGrants.mockResolvedValueOnce(
			err(
				new PubkyError('Invalid PoP proof: PoP timestamp out of range', {
					kind: 'server',
					status: 401,
					operation: 'listGrants',
				}),
			),
		);

		const result = await listAuthorizedGrants({ pubky: 'user-pubky', dispatch: jest.fn() });

		expect(result.isErr()).toBe(true);
		if (result.isErr()) {
			expect(result.error.message).toBe('auth.dispatchPending.clock');
			expect(getGrantError(result.error, 'Failed to load', 'grants.paykitUnavailable')).toBe(
				'auth.dispatchPending.clock',
			);
		}
	});

	it.each([
		[
			'transport timeout',
			new PubkyError('operation timed out', { kind: 'transport', transportKind: 'timeout' }),
		],
		[
			'transport connection failure',
			new PubkyError('connection refused', { kind: 'transport', transportKind: 'connection' }),
		],
		['HTTP 500', new PubkyError('Internal Server Error', { kind: 'server', status: 500 })],
		['HTTP 502', new PubkyError('Bad Gateway', { kind: 'server', status: 502 })],
		['HTTP 503', new PubkyError('Service Unavailable', { kind: 'server', status: 503 })],
		['HTTP 504', new PubkyError('Gateway Timeout', { kind: 'server', status: 504 })],
		['HTTP 429', new PubkyError('Too Many Requests', { kind: 'server', status: 429 })],
		['HTTP 408', new PubkyError('Request Timeout', { kind: 'server', status: 408 })],
		[
			'retryable Pkarr error',
			new PubkyError('Failed to resolve the DHT record', { kind: 'pkarr', retryable: true }),
		],
		[
			'transport credential refresh failure',
			new PubkyError('Grant credential refresh failed', { kind: 'credentialRefresh' }),
		],
		[
			'HTTP 408 credential refresh failure',
			new PubkyError('Grant credential refresh failed with status 408', {
				kind: 'credentialRefresh',
				status: 408,
			}),
		],
		[
			'HTTP 429 credential refresh failure',
			new PubkyError('Grant credential refresh failed with status 429', {
				kind: 'credentialRefresh',
				status: 429,
			}),
		],
		[
			'HTTP 503 credential refresh failure',
			new PubkyError('Grant credential refresh failed with status 503', {
				kind: 'credentialRefresh',
				status: 503,
			}),
		],
	])(
		'preserves the stored session without revalidating on typed transient listGrants failure (%s)',
		async (_, error) => {
			mockListGrants.mockResolvedValueOnce(err(error));
			const dispatch = jest.fn();

			const result = await listAuthorizedGrants({ pubky: 'user-pubky', dispatch });

			expect(result.isErr()).toBe(true);
			if (result.isErr()) {
				expect(result.error).toBe(error);
			}
			expect(mockRevalidateSession).not.toHaveBeenCalled();
			expect(resetSessionSecretMock).not.toHaveBeenCalled();
			expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'pubky/removeSession' }));
			expect(mockSignIn).not.toHaveBeenCalled();
		},
	);

	it.each([
		'Failed to import session: Request failed: Server responded with an error: 401 Unauthorized - Invalid PoP proof: PoP timestamp out of range',
		'Failed to revalidate session: Request failed: Server responded with an error: 401 Unauthorized - Invalid PoP proof: PoP timestamp out of range',
	])(
		'preserves the stored session and surfaces the clock error when revalidateSession fails with PoP timestamp skew (%s)',
		async message => {
			mockListGrants.mockResolvedValueOnce(err('Failed to list grants'));
			mockRevalidateSession.mockResolvedValueOnce(err(message));
			const dispatch = jest.fn();

			const result = await listAuthorizedGrants({ pubky: 'user-pubky', dispatch });

			expect(result.isErr()).toBe(true);
			if (result.isErr()) {
				expect(result.error.message).toBe('auth.dispatchPending.clock');
			}
			expect(resetSessionSecretMock).not.toHaveBeenCalled();
			expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'pubky/removeSession' }));
			expect(mockSignIn).not.toHaveBeenCalled();
		},
	);

	it.each([
		'Failed to import session: Request failed: HTTP transport error: error sending request for url (https://hs/auth/grant/session): operation timed out',
		'Failed to import session: Request failed: HTTP transport error: error sending request for url (https://hs/auth/grant/session): connection refused',
		'Failed to import session: Request failed: Server responded with an error: 500 Internal Server Error - internal',
		'Failed to import session: Request failed: Server responded with an error: 502 Bad Gateway - bad gateway',
		'Failed to import session: Request failed: Server responded with an error: 503 Service Unavailable - unavailable',
		'Failed to import session: Request failed: Server responded with an error: 504 Gateway Timeout - timeout',
		'Failed to import session: Request failed: Server responded with an error: 429 Too Many Requests - slow down',
		'Failed to import session: Request failed: Server responded with an error: 408 Request Timeout - timeout',
		'Failed to import session: Request failed: JSON decode error: expected value at line 1 column 1',
		'Failed to import session: Request failed: grant session response exceeds the 65536-byte limit',
		'Failed to import session: Pkarr operation failed: Failed to resolve the DHT record: timeout',
		'Failed to import session: Credential refresh failed: Grant credential refresh request failed',
		'Failed to import session: Credential refresh failed: Grant credential refresh failed (status: None)',
		'Failed to import session: Credential refresh failed: Grant credential refresh response exceeds the 65536-byte limit',
		'Failed to import session: Credential refresh failed: Grant credential refresh response exceeds the 512-byte limit',
		'Failed to import session: Credential refresh failed: Grant credential refresh failed (status: Some(503))',
		'Failed to import session: Credential refresh failed: Server responded with an error: 503 Service Unavailable',
		'Failed to import session: Credential refresh failed: error sending request for url (https://hs:443/auth/grant/session): connection refused',
		'Failed to import session: Credential refresh failed: retry-after: 420 seconds',
		'Failed to revalidate session: Credential refresh failed: Grant credential refresh request failed',
		'Failed to revalidate session: Request failed: Server responded with an error: 503 Service Unavailable - Session is no longer valid',
		'Failed to revalidate session: temporary failure',
		'Failed to import session: Client build failed: Failed to build the HTTP client',
	])(
		'preserves the stored session when revalidateSession reports a transient import failure (%s)',
		async message => {
			mockListGrants.mockResolvedValueOnce(err('Failed to list grants'));
			mockRevalidateSession.mockResolvedValueOnce(err(message));
			const dispatch = jest.fn();

			const result = await listAuthorizedGrants({ pubky: 'user-pubky', dispatch });

			expect(result.isErr()).toBe(true);
			expect(mockRevalidateSession).toHaveBeenCalledWith('root-grant-secret');
			expect(resetSessionSecretMock).not.toHaveBeenCalled();
			expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'pubky/removeSession' }));
			expect(mockSignIn).not.toHaveBeenCalled();
		},
	);

	it.each([
		'Session is no longer valid (expired or invalidated)',
		'Failed to import session: Invalid session secret',
		'Failed to import session: Request failed: Server responded with an error: 401 Unauthorized - Grant has been revoked',
		'Failed to import session: Request failed: Server responded with an error: 401 Unauthorized - Invalid PoP proof: PoP grant ID mismatch',
		'Failed to import session: Request failed: Server responded with an error: 403 Forbidden - Account disabled',
		'Failed to import session: Request failed: Server responded with an error: 404 Not Found - Grant not found',
		'Failed to import session: Request failed: Invalid request/URI: invalid stored grant credential homeserver public key',
		'Failed to import session: Authentication error: General authentication error: stored grant credential has expired',
		'Failed to import session: Credential refresh failed: Grant credential refresh failed (status: Some(401))',
		'Failed to import session: Credential refresh failed: Server responded with an error: 403 Forbidden - Account disabled',
		'Failed to revalidate session: Credential refresh failed: Grant credential refresh failed (status: Some(403))',
		'Credential refresh failed: Grant credential refresh failed with status 401',
		'Grant credential refresh failed (status: Some(403))',
	])(
		'discards and replaces the stored session when revalidateSession confirms it is invalid (%s)',
		async message => {
			mockListGrants
				.mockResolvedValueOnce(err(new PubkyError('Grant has been revoked', { kind: 'server', status: 401 })))
				.mockResolvedValueOnce(
					ok([
						thirdPartyGrant,
						{ ...thirdPartyGrant, grant_id: 'replacement-ring-grant', client_id: 'app.pubkyring' },
					]),
				);
			mockRevalidateSession.mockResolvedValueOnce(err(message));
			mockSignIn.mockResolvedValueOnce(
				ok({
					grant_secret: 'replacement-grant-secret',
					grant_id: 'replacement-ring-grant',
					capabilities: ['/:rw'],
				}),
			);
			const dispatch = jest.fn();

			const result = await listAuthorizedGrants({ pubky: 'user-pubky', dispatch });

			expect(result.isOk()).toBe(true);
			if (result.isOk()) {
				expect(result.value).toEqual({
					grants: [thirdPartyGrant],
					sessionId: 'new-root-session',
				});
			}
			expect(mockRevalidateSession).toHaveBeenCalledWith('root-grant-secret');
			expect(resetSessionSecretMock).toHaveBeenCalledWith({
				pubky: 'user-pubky',
				sessionId: 'root-session',
			});
			expect(dispatch).toHaveBeenCalledWith({
				type: 'pubky/removeSession',
				payload: { pubky: 'user-pubky', sessionId: 'root-session' },
			});
			expect(mockSignIn).toHaveBeenCalled();
		},
	);

	it.each([
		['HTTP 401', 401],
		['HTTP 403', 403],
		['HTTP 404', 404],
	])(
		'discards and replaces the stored session when revalidateSession returns a typed credentialRefresh %s error',
		async (_, status) => {
			mockListGrants
				.mockResolvedValueOnce(
					err(new PubkyError('Grant credential refresh failed', { kind: 'credentialRefresh', status })),
				)
				.mockResolvedValueOnce(
					ok([
						thirdPartyGrant,
						{ ...thirdPartyGrant, grant_id: 'replacement-ring-grant', client_id: 'app.pubkyring' },
					]),
				);
			mockRevalidateSession.mockResolvedValueOnce(
				err(new PubkyError('Grant credential refresh failed', { kind: 'credentialRefresh', status })),
			);
			mockSignIn.mockResolvedValueOnce(
				ok({
					grant_secret: 'replacement-grant-secret',
					grant_id: 'replacement-ring-grant',
					capabilities: ['/:rw'],
				}),
			);
			const dispatch = jest.fn();

			const result = await listAuthorizedGrants({ pubky: 'user-pubky', dispatch });

			expect(result.isOk()).toBe(true);
			if (result.isOk()) {
				expect(result.value).toEqual({
					grants: [thirdPartyGrant],
					sessionId: 'new-root-session',
				});
			}
			expect(mockRevalidateSession).toHaveBeenCalledWith('root-grant-secret');
			expect(resetSessionSecretMock).toHaveBeenCalledWith({
				pubky: 'user-pubky',
				sessionId: 'root-session',
			});
			expect(dispatch).toHaveBeenCalledWith({
				type: 'pubky/removeSession',
				payload: { pubky: 'user-pubky', sessionId: 'root-session' },
			});
			expect(mockSignIn).toHaveBeenCalled();
		},
	);

	it.each([
		['no status', undefined],
		['HTTP 200', 200],
		['HTTP 408', 408],
		['HTTP 429', 429],
		['HTTP 503', 503],
	])(
		'preserves the stored session when revalidateSession returns a non-invalid typed credentialRefresh error (%s)',
		async (_, status) => {
			mockListGrants.mockResolvedValueOnce(err('Failed to list grants'));
			mockRevalidateSession.mockResolvedValueOnce(
				err(new PubkyError('Grant credential refresh failed', { kind: 'credentialRefresh', status })),
			);
			const dispatch = jest.fn();

			const result = await listAuthorizedGrants({ pubky: 'user-pubky', dispatch });

			expect(result.isErr()).toBe(true);
			expect(mockRevalidateSession).toHaveBeenCalledWith('root-grant-secret');
			expect(resetSessionSecretMock).not.toHaveBeenCalled();
			expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'pubky/removeSession' }));
			expect(mockSignIn).not.toHaveBeenCalled();
		},
	);

	it('discards and replaces the stored session when listGrants returns credentialRefresh 403 and revalidateSession omits the status', async () => {
		mockListGrants
			.mockResolvedValueOnce(
				err(
					new PubkyError('Grant credential refresh failed with status 403', {
						kind: 'credentialRefresh',
						status: 403,
					}),
				),
			)
			.mockResolvedValueOnce(
				ok([
					thirdPartyGrant,
					{ ...thirdPartyGrant, grant_id: 'replacement-ring-grant', client_id: 'app.pubkyring' },
				]),
			);
		mockRevalidateSession.mockResolvedValueOnce(
			err('Failed to revalidate session: Credential refresh failed: Grant credential refresh request failed'),
		);
		mockSignIn.mockResolvedValueOnce(
			ok({
				grant_secret: 'replacement-grant-secret',
				grant_id: 'replacement-ring-grant',
				capabilities: ['/:rw'],
			}),
		);
		const dispatch = jest.fn();

		const result = await listAuthorizedGrants({ pubky: 'user-pubky', dispatch });

		expect(result.isOk()).toBe(true);
		if (result.isOk()) {
			expect(result.value).toEqual({
				grants: [thirdPartyGrant],
				sessionId: 'new-root-session',
			});
		}
		expect(mockRevalidateSession).toHaveBeenCalledWith('root-grant-secret');
		expect(resetSessionSecretMock).toHaveBeenCalledWith({
			pubky: 'user-pubky',
			sessionId: 'root-session',
		});
		expect(dispatch).toHaveBeenCalledWith({
			type: 'pubky/removeSession',
			payload: { pubky: 'user-pubky', sessionId: 'root-session' },
		});
		expect(mockSignIn).toHaveBeenCalled();
	});

	it('preserves the stored session when listGrants returns credentialRefresh 403 but revalidateSession fails with transport timeout', async () => {
		mockListGrants.mockResolvedValueOnce(
			err(
				new PubkyError('Grant credential refresh failed with status 403', {
					kind: 'credentialRefresh',
					status: 403,
				}),
			),
		);
		mockRevalidateSession.mockResolvedValueOnce(
			err('Failed to import session: Request failed: HTTP transport error: timed out'),
		);
		const dispatch = jest.fn();

		const result = await listAuthorizedGrants({ pubky: 'user-pubky', dispatch });

		expect(result.isErr()).toBe(true);
		expect(mockRevalidateSession).toHaveBeenCalledWith('root-grant-secret');
		expect(resetSessionSecretMock).not.toHaveBeenCalled();
		expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'pubky/removeSession' }));
		expect(mockSignIn).not.toHaveBeenCalled();
	});

	describe('multiple stored sessions on the same homeserver', () => {
		const secondRootSession = {
			...rootSession,
			id: 'second-root-session',
			grant_id: 'second-ring-grant',
			created_at: 2,
		};

		beforeEach(() => {
			getPubkyDataFromStoreMock.mockReturnValue({
				signedUp: true,
				homeserver: PRODUCTION_HOMESERVER,
				sessions: [rootSession, secondRootSession],
			} as ReturnType<typeof getPubkyDataFromStore>);
			getSessionSecretMock.mockImplementation(async ({ sessionId }) =>
				ok(sessionId === rootSession.id ? 'root-grant-secret' : 'second-grant-secret'),
			);
		});

		it.each([
			[
				'transport timeout',
				new PubkyError('operation timed out', { kind: 'transport', transportKind: 'timeout' }),
			],
			['HTTP 503', new PubkyError('Service Unavailable', { kind: 'server', status: 503 })],
			[
				'statusless credentialRefresh',
				new PubkyError('Grant credential refresh failed', { kind: 'credentialRefresh' }),
			],
		])(
			'tries the next stored session when the first hits a transient listGrants error (%s)',
			async (_, error) => {
				mockListGrants
					.mockResolvedValueOnce(err(error))
					.mockResolvedValueOnce(
						ok([
							thirdPartyGrant,
							{ ...thirdPartyGrant, grant_id: 'current-ring-grant', client_id: 'app.pubkyring' },
							{ ...thirdPartyGrant, grant_id: 'second-ring-grant', client_id: 'app.pubkyring' },
						]),
					);
				const dispatch = jest.fn();

				const result = await listAuthorizedGrants({ pubky: 'user-pubky', dispatch });

				expect(result.isOk()).toBe(true);
				if (result.isOk()) {
					expect(result.value).toEqual({
						grants: [thirdPartyGrant],
						sessionId: 'second-root-session',
					});
				}
				expect(mockListGrants.mock.calls).toEqual([['root-grant-secret'], ['second-grant-secret']]);
				expect(mockRevalidateSession).not.toHaveBeenCalled();
				expect(resetSessionSecretMock).not.toHaveBeenCalled();
				expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'pubky/removeSession' }));
				expect(mockSignIn).not.toHaveBeenCalled();
			},
		);

		it('returns the transient error without discarding either session when all stored sessions hit transient errors', async () => {
			const firstError = new PubkyError('operation timed out', {
				kind: 'transport',
				transportKind: 'timeout',
			});
			const secondError = new PubkyError('Service Unavailable', { kind: 'server', status: 503 });
			mockListGrants.mockResolvedValueOnce(err(firstError)).mockResolvedValueOnce(err(secondError));
			const dispatch = jest.fn();

			const result = await listAuthorizedGrants({ pubky: 'user-pubky', dispatch });

			expect(result.isErr()).toBe(true);
			if (result.isErr()) {
				expect(result.error).toBe(secondError);
			}
			expect(mockListGrants.mock.calls).toEqual([['root-grant-secret'], ['second-grant-secret']]);
			expect(mockRevalidateSession).not.toHaveBeenCalled();
			expect(resetSessionSecretMock).not.toHaveBeenCalled();
			expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'pubky/removeSession' }));
			expect(mockSignIn).not.toHaveBeenCalled();
		});

		it('returns the clock error immediately without trying a second stored session', async () => {
			mockListGrants.mockResolvedValueOnce(
				err(
					new PubkyError('Invalid PoP proof: PoP timestamp out of range', {
						kind: 'server',
						status: 401,
						operation: 'listGrants',
					}),
				),
			);
			const dispatch = jest.fn();

			const result = await listAuthorizedGrants({ pubky: 'user-pubky', dispatch });

			expect(result.isErr()).toBe(true);
			if (result.isErr()) {
				expect(result.error.message).toBe('auth.dispatchPending.clock');
			}
			expect(getSessionSecretMock).toHaveBeenCalledTimes(1);
			expect(mockListGrants.mock.calls).toEqual([['root-grant-secret']]);
			expect(mockRevalidateSession).not.toHaveBeenCalled();
			expect(resetSessionSecretMock).not.toHaveBeenCalled();
			expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'pubky/removeSession' }));
			expect(mockSignIn).not.toHaveBeenCalled();
		});
	});

	it('does not create a management grant for an adopted pubky', async () => {
		getPubkyDataFromStoreMock.mockReturnValue({
			sourceApp: 'bitkit',
			sessions: [],
		} as unknown as ReturnType<typeof getPubkyDataFromStore>);

		const result = await listAuthorizedGrants({ pubky: 'adopted-pubky', dispatch: jest.fn() });

		expect(result.isErr()).toBe(true);
		expect(mockSignIn).not.toHaveBeenCalled();
	});

	const revocation = {
		pubky: 'user-pubky',
		sessionId: rootSession.id,
		grantId: thirdPartyGrant.grant_id,
		isCurrent: () => true,
	};

	it.each([
		{ mapping: ok(STAGING_HOMESERVER), error: 'homeservers.accountChanged' },
		{ mapping: err<string>('Lookup failed'), error: 'Lookup failed' },
	])('rejects an unverified homeserver before reading the session ($error)', async ({ mapping, error }) => {
		mockGetHomeserver.mockResolvedValueOnce(mapping);
		const result = await revokeAuthorizedGrant(revocation);
		expect(result.isErr() && result.error.message).toBe(error);
		expect(getSessionSecretMock).not.toHaveBeenCalled();
		expect(mockRevokeGrant).not.toHaveBeenCalled();
	});

	it.each([
		['homeserver discovery', mockGetHomeserver, PRODUCTION_HOMESERVER],
		['keychain access', getSessionSecretMock, 'root-grant-secret'],
	] as const)('stops when the reviewed list changes during %s', async (phase, operation, value) => {
		let current = true;
		operation.mockImplementationOnce(async () => {
			current = false;
			return ok(value);
		});
		const result = await revokeAuthorizedGrant({ ...revocation, isCurrent: () => current });
		expect(result.isErr() && result.error.message).toBe('grants.listChanged');
		if (phase === 'homeserver discovery') expect(getSessionSecretMock).not.toHaveBeenCalled();
		expect(mockRevokeGrant).not.toHaveBeenCalled();
	});

	describe('refused by the homeserver', () => {
		const signedOut = 'Server responded with an error: 401 Unauthorized - ';
		const clock = `${signedOut}Invalid PoP proof: PoP timestamp out of range`;
		const list = (): Promise<Result<unknown>> => {
			getPubkyDataFromStoreMock.mockReturnValue({
				signedUp: true,
				homeserver: PRODUCTION_HOMESERVER,
				sessions: [],
			} as unknown as ReturnType<typeof getPubkyDataFromStore>);
			return listAuthorizedGrants({ pubky: 'user-pubky', dispatch: jest.fn() });
		};

		it.each<[string, jest.Mock, () => Promise<Result<unknown>>]>([
			['Failed to sign in: Request failed: ', mockSignIn, list],
			['Failed to sign in: Authentication error: Request failed: ', mockSignIn, list],
			['Failed to import session: Request failed: ', mockRevokeGrant, () => revokeAuthorizedGrant(revocation)],
		])('says that the clock is off, and nothing else in its place (%s)', async (prefix, native, ask) => {
			for (const [answer, shown] of [
				[`${prefix}${clock}`, 'auth.dispatchPending.clock'],
				...[
					`${prefix}${signedOut}Invalid PoP proof: PoP grant ID mismatch`,
					`${prefix}${signedOut}Grant has expired`,
					`${prefix}Server responded with an error: 502 Bad Gateway - ${clock}`,
				].map(other => [other, other]),
			]) {
				native.mockResolvedValueOnce(err(answer));
				const result = await ask();
				expect(result.isErr() && result.error.message).toBe(shown);
			}
		});
	});

	it('does not report success if the account changed during native revocation', async () => {
		mockRevokeGrant.mockImplementationOnce(async () => {
			getPubkyDataFromStoreMock.mockReturnValue({
				signedUp: true,
				homeserver: STAGING_HOMESERVER,
				sessions: [rootSession],
			} as ReturnType<typeof getPubkyDataFromStore>);
			return ok('Grant revoked');
		});
		const result = await revokeAuthorizedGrant(revocation);
		expect(result.isErr() && result.error.message).toBe('homeservers.accountChanged');
	});

	it.each([{ cleanupOnly: true }, { homeserver: STAGING_HOMESERVER }, { homeserver: undefined }])(
		'refuses to revoke with an inactive management session (%j)',
		async overrides => {
			getPubkyDataFromStoreMock.mockReturnValue({
				signedUp: true,
				homeserver: PRODUCTION_HOMESERVER,
				sessions: [{ ...rootSession, ...overrides }],
			} as ReturnType<typeof getPubkyDataFromStore>);

			const result = await revokeAuthorizedGrant(revocation);

			expect(result.isErr()).toBe(true);
			expect(mockRevokeGrant).not.toHaveBeenCalled();
		},
	);

	it('revokes a grant with the selected management session', async () => {
		const result = await revokeAuthorizedGrant(revocation);

		expect(result.isOk()).toBe(true);
		expect(mockRevokeGrant).toHaveBeenCalledWith('root-grant-secret', thirdPartyGrant.grant_id);
	});
});
