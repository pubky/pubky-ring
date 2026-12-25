import { err, ok, type Result } from '@synonymdev/result';
import * as ReactNativePubky from '@synonymdev/react-native-pubky';
import { getSessionSecret, resetSessionSecret, setSessionSecret } from '../src/utils/keychain.ts';
import { getPubkyDataFromStore } from '../src/utils/store-helpers.ts';
import { isSignerBusy } from '../src/utils/dispatch.ts';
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

jest.mock('../src/utils/dispatch.ts', () => ({
	...jest.requireActual('../src/utils/dispatch.ts'),
	isSignerBusy: jest.fn(),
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
		jest.mocked(isSignerBusy).mockReturnValue(false);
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
			jest.mocked(isSignerBusy).mockReturnValue(true);
			mockListGrants.mockResolvedValue(ok([leftBehind]));
			expect(await list()).toEqual([]);
			expect(isSignerBusy).toHaveBeenCalledWith('user-pubky');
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
