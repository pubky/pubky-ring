import { err, ok } from '@synonymdev/result';
import * as NativePubky from '@synonymdev/react-native-pubky';
import { configureStore } from '@reduxjs/toolkit';
import {
	importPubky,
	listAuthorizedGrants,
	signInToHomeserver,
	signInToOtherHomeserver,
	signOutRingFromHomeserver,
	signUpToHomeserver,
} from '../src/utils/pubky';
import { refreshAuthorizedGrants } from '../src/utils/authorizedGrants';
import { restoreDispatch } from '../src/utils/dispatch';
import { getAllPubkysFromStore, getPubkyDataFromStore } from '../src/utils/store-helpers';
import {
	getSessionSecret,
	isKeychainWipeActiveOrCompleted,
	resetSessionSecret,
	resetPubkySessionSecrets,
	savePubkySecrets,
	setSessionSecret,
} from '../src/utils/keychain';
import { publishOwnedPubky } from '../src/utils/sharedPubky';
import { defaultPubkyState, initialState } from '../src/store/shapes/pubky';
import { PRODUCTION_HOMESERVER, STAGING_HOMESERVER } from '../src/utils/constants';
import { HomeserverChangedError } from '../src/utils/homeserverChangedError';
import { NoAccountError } from '../src/utils/noAccountError';
import { sanitizePubkySessions } from '../src/store/transforms/pubkyPersistence';
import type { Pubky } from '../src/types/pubky';
import type { Dispatch } from 'redux';

jest.mock('immer', () => jest.requireActual('../node_modules/immer/dist/cjs/index.js'));
jest.mock('@synonymdev/react-native-pubky', () => ({
	signIn: jest.fn(),
	signOut: jest.fn(),
	listGrants: jest.fn(),
	revalidateSession: jest.fn(),
	revokeGrant: jest.fn(),
	republishHomeserver: jest.fn(),
	publish: jest.fn(),
	signUp: jest.fn(),
	getPublicKeyFromSecretKey: jest.fn(),
	getHomeserver: jest.fn(),
	get: jest.fn(),
}));
jest.mock('@synonymdev/react-native-toast', () => ({ showToast: jest.fn() }));
jest.mock('uuid', () => ({
	v5: (secret: string) => (secret === 'temporary-secret' ? 'temporary-session' : `session-${secret}`),
}));
jest.mock('../src/i18n', () => ({ __esModule: true, default: { t: (key: string) => key } }));
jest.mock('../src/sheets/sheetNavigation.tsx', () => ({ waitForSheetToClose: jest.fn() }));
jest.mock('../src/utils/helpers', () => ({ checkNetworkConnection: jest.fn() }));
jest.mock('../src/utils/store-helpers', () => ({
	getPubkyDataFromStore: jest.fn(),
	getAllPubkysFromStore: jest.fn(() => ({})),
	getSessionsToClearFromStore: jest.fn(() => []),
	flushStore: jest.fn(async () => undefined),
}));
jest.mock('../src/utils/sharedPubky', () => ({ publishOwnedPubky: jest.fn() }));
jest.mock('../src/utils/dispatch', () => ({
	enrolledDispatchApps: jest.fn(async () => ({ apps: [], isComplete: true })),
	settledRevocations: () => [],
	restoreDispatch: jest.fn(async () => undefined),
}));
jest.mock('../src/utils/keychain', () => ({
	getKeychainWipeEpoch: jest.fn(() => 0),
	isKeychainWipeActiveOrCompleted: jest.fn(() => false),
	getPubkySigningSecret: jest.fn(async () => {
		const { ok: resultOk } = require('@synonymdev/result');
		return resultOk('identity-secret');
	}),
	readKeychainEntry: jest.fn(async () => ({ status: 'not_found' })),
	setSessionSecret: jest.fn(),
	getSessionSecret: jest.fn(),
	resetSessionSecret: jest.fn(async () => {
		const { ok: resultOk } = require('@synonymdev/result');
		return resultOk(true);
	}),
	savePubkySecrets: jest.fn(async ({ confirm }) => confirm()),
	resetPubkyKeychainData: jest.fn(async () => {
		const { ok: resultOk } = require('@synonymdev/result');
		return resultOk(true);
	}),
	resetPubkySessionSecrets: jest.fn(),
}));
jest.mock('../src/store/slices/pubkysSlice', () => ({
	addProcessing: (payload: unknown) => ({ type: 'pubky/addProcessing', payload }),
	removeProcessing: (payload: unknown) => ({ type: 'pubky/removeProcessing', payload }),
	addSession: (payload: unknown) => ({ type: 'pubky/addSession', payload }),
	removeSession: (payload: unknown) => ({ type: 'pubky/removeSession', payload }),
	addSessionToClear: (payload: unknown) => ({ type: 'pubky/addSessionToClear', payload }),
	setPubkyData: (payload: unknown) => ({ type: 'pubky/setPubkyData', payload }),
	setSignedUp: (payload: unknown) => ({ type: 'pubky/setSignedUp', payload }),
	addPubky: (payload: unknown) => ({ type: 'pubky/addPubky', payload }),
	setHomeserver: (payload: unknown) => ({ type: 'pubky/setHomeserver', payload }),
}));
const native = NativePubky as unknown as Record<string, jest.Mock>;
const data = getPubkyDataFromStore as jest.Mock;
const clearSecrets = resetPubkySessionSecrets as jest.Mock;
const saveSecret = setSessionSecret as jest.Mock;
const resetSecret = resetSessionSecret as jest.Mock;
const temporary = {
	homeserver: PRODUCTION_HOMESERVER,
	pubky: 'user',
	grant_id: 'temporary',
	grant_secret: 'temporary-secret',
	capabilities: ['/:rw'],
};
const sessions = ['ring-one', 'ring-two'].map(id => ({
	id,
	grant_id: id,
	capabilities: ['/:rw'],
	created_at: 1,
}));
const args = (dispatch: Dispatch = jest.fn()) => ({
	pubky: 'user',
	homeserver: PRODUCTION_HOMESERVER,
	dispatch,
});

beforeEach(() => {
	jest.clearAllMocks();
	for (const mock of Object.values(native)) {
		if (jest.isMockFunction(mock)) mock.mockReset();
	}
	(getSessionSecret as jest.Mock).mockReset();
	data.mockReturnValue({ ...defaultPubkyState, homeserver: PRODUCTION_HOMESERVER, signedUp: true, sessions });
	native.signIn.mockResolvedValue(ok(temporary));
	native.signOut.mockResolvedValue(ok('signed out'));
	native.listGrants.mockResolvedValue(
		ok(
			['ring-one', 'ring-two', 'temporary', 'another-app', 'another-ring-device'].map(grant_id => ({
				grant_id,
			})),
		),
	);
	native.revokeGrant.mockResolvedValue(ok('revoked'));
	native.republishHomeserver.mockResolvedValue(ok('published'));
	saveSecret.mockResolvedValue(ok('stored'));
	resetSecret.mockResolvedValue(ok(true));
	(getSessionSecret as jest.Mock).mockResolvedValue(ok('stored-secret'));
	clearSecrets.mockResolvedValue(ok(true));
});

const deferred = <T>() => {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>(finish => {
		resolve = finish;
	});
	return { promise, resolve };
};
const createStore = (overrides: Partial<Pubky> = {}) => {
	const reducer = jest.requireActual('../src/store/slices/pubkysSlice').default;
	const store = configureStore({
		reducer,
		preloadedState: {
			...initialState,
			pubkys: {
				user: {
					...defaultPubkyState,
					homeserver: PRODUCTION_HOMESERVER,
					signedUp: true,
					sessions: [],
					...overrides,
				},
				other: { ...defaultPubkyState, homeserver: PRODUCTION_HOMESERVER, signedUp: true, sessions: [] },
			},
		},
	});
	data.mockImplementation((pubky: string) => (store.getState() as typeof initialState).pubkys[pubky]);
	return store;
};

describe('refresh and sign-out ordering', () => {
	beforeEach(() => {
		native.getHomeserver.mockResolvedValue(ok(STAGING_HOMESERVER));
	});

	it.each(['lookup', 'sign-in', 'keychain'])(
		'does not overwrite a completed homeserver switch when refresh is held at %s',
		async phase => {
			const previous = { ...sessions[0], grant_id: 'temporary', homeserver: PRODUCTION_HOMESERVER };
			const store = createStore({ sessions: phase === 'lookup' ? [previous] : [] });
			const entered = deferred<void>();
			const release = deferred<void>();
			if (phase === 'lookup') {
				native.getHomeserver.mockImplementationOnce(async () => {
					entered.resolve();
					await release.promise;
					return ok(STAGING_HOMESERVER);
				});
			}
			native.signIn.mockImplementationOnce(async () => {
				if (phase === 'sign-in') {
					entered.resolve();
					await release.promise;
				}
				return ok(temporary);
			});
			saveSecret.mockImplementationOnce(async () => {
				if (phase === 'keychain') {
					entered.resolve();
					await release.promise;
				}
				return ok('stored');
			});
			const switched = {
				...temporary,
				homeserver: STAGING_HOMESERVER,
				grant_id: 'switch-grant',
				grant_secret: 'switch-secret',
			};
			native.signUp.mockResolvedValueOnce(ok(switched));
			(getSessionSecret as jest.Mock).mockResolvedValue(ok('switch-secret'));
			native.listGrants.mockResolvedValue(
				ok([{ grant_id: 'switch-grant' }, { grant_id: 'app-on-new-server' }]),
			);

			const refresh = listAuthorizedGrants({ pubky: 'user', dispatch: store.dispatch });
			await entered.promise;
			expect(
				(await signUpToHomeserver({ ...args(store.dispatch), homeserver: STAGING_HOMESERVER })).isOk(),
			).toBe(true);
			expect(store.getState().pubkys.user.homeserver).toBe(STAGING_HOMESERVER);
			release.resolve();
			const stale = await refresh;
			expect(store.getState().pubkys.user.homeserver).toBe(STAGING_HOMESERVER);
			expect(stale.isErr()).toBe(true);
			expect(store.getState().pubkys.user.sessions).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ grant_id: 'temporary', homeserver: PRODUCTION_HOMESERVER }),
					expect.objectContaining({ grant_id: 'switch-grant', homeserver: STAGING_HOMESERVER }),
				]),
			);
			const next = await listAuthorizedGrants({ pubky: 'user', dispatch: store.dispatch });
			expect(next.isOk()).toBe(true);
			if (next.isOk()) expect(next.value.grants).toEqual([{ grant_id: 'app-on-new-server' }]);
			expect(native.signIn).toHaveBeenCalledTimes(phase === 'lookup' ? 0 : 1);
			expect(native.listGrants.mock.calls).toEqual([['switch-secret']]);
			expect(native.republishHomeserver.mock.calls).toEqual([['identity-secret', STAGING_HOMESERVER]]);
		},
	);

	it.each(['still valid', 'invalid', 'cleanup-only', 'absent'])(
		'reuses the mapped-server session across refreshes when the old session is %s',
		async state => {
			const previous = {
				...sessions[0],
				homeserver: PRODUCTION_HOMESERVER,
				...(state === 'cleanup-only' ? { cleanupOnly: true } : {}),
			};
			const store = createStore({ sessions: state === 'absent' ? [] : [previous] });
			native.signIn.mockResolvedValue(ok({ ...temporary, homeserver: STAGING_HOMESERVER }));
			(getSessionSecret as jest.Mock).mockImplementation(async ({ sessionId }) =>
				ok(sessionId === 'temporary-session' ? 'temporary-secret' : 'old-secret'),
			);
			native.listGrants.mockImplementation(async (token: string) =>
				token === 'old-secret'
					? ok([{ grant_id: previous.grant_id }])
					: ok([{ grant_id: 'temporary' }, { grant_id: 'another-app' }]),
			);
			if (state === 'invalid') {
				native.getHomeserver.mockResolvedValueOnce(ok(PRODUCTION_HOMESERVER));
				native.listGrants.mockResolvedValueOnce(err('Session is no longer valid'));
				native.revalidateSession.mockResolvedValueOnce(err('Session is no longer valid'));
			}

			for (let i = 0; i < 5; i++) {
				const result = await listAuthorizedGrants({ pubky: 'user', dispatch: store.dispatch });
				expect(result.isOk()).toBe(true);
				if (result.isOk()) expect(result.value.grants).toEqual([{ grant_id: 'another-app' }]);
			}
			expect(native.signIn).toHaveBeenCalledTimes(1);
			expect(saveSecret).toHaveBeenCalledTimes(1);
			expect(store.getState().pubkys.user).toEqual(
				expect.objectContaining({
					homeserver: STAGING_HOMESERVER,
					lastKnownHomeserver: STAGING_HOMESERVER,
					signedUp: true,
				}),
			);
			if (state === 'still valid' || state === 'cleanup-only') {
				expect(native.listGrants).not.toHaveBeenCalledWith('old-secret');
				expect(store.getState().pubkys.user.sessions).toContainEqual(previous);
			} else {
				expect(store.getState().pubkys.user.sessions).toHaveLength(1);
			}
			expect(native.publish).not.toHaveBeenCalled();
			expect(native.republishHomeserver).not.toHaveBeenCalled();
		},
	);
	it('remembers the mapped server even when the first grant list fails', async () => {
		const store = createStore();
		native.signIn.mockResolvedValue(ok({ ...temporary, homeserver: STAGING_HOMESERVER }));
		native.listGrants.mockResolvedValueOnce(err('Offline')).mockResolvedValue(ok([]));

		expect((await listAuthorizedGrants({ pubky: 'user', dispatch: store.dispatch })).isErr()).toBe(true);
		expect((await listAuthorizedGrants({ pubky: 'user', dispatch: store.dispatch })).isOk()).toBe(true);
		expect(native.signIn).toHaveBeenCalledTimes(1);
		expect(saveSecret).toHaveBeenCalledTimes(1);
		expect(store.getState().pubkys.user.homeserver).toBe(STAGING_HOMESERVER);
	});

	it('does not republish the cached homeserver when a grant refresh cannot sign in', async () => {
		const store = createStore();
		native.signIn.mockResolvedValue(err('Offline'));

		const result = await refreshAuthorizedGrants({ pubky: 'user', dispatch: store.dispatch });

		expect(result.isErr()).toBe(true);
		expect(native.signIn).toHaveBeenCalledTimes(1);
		expect(native.republishHomeserver).not.toHaveBeenCalled();
	});

	it.each(['sign-in', 'keychain'])(
		'waits for a refresh held at %s, revokes its grant, and rejects queued refreshes',
		async phase => {
			const store = createStore();
			const entered = deferred<void>();
			const release = deferred<void>();
			native.signIn.mockImplementationOnce(async () => {
				if (phase === 'sign-in') {
					entered.resolve();
					await release.promise;
				}
				return ok({ ...temporary, grant_id: 'refresh', grant_secret: 'refresh-secret' });
			});
			saveSecret.mockImplementationOnce(async () => {
				if (phase === 'keychain') {
					entered.resolve();
					await release.promise;
				}
				return ok('stored');
			});
			native.listGrants.mockResolvedValue(
				ok(['refresh', 'temporary', 'another-app'].map(grant_id => ({ grant_id }))),
			);
			const refresh = refreshAuthorizedGrants({ pubky: 'user', dispatch: store.dispatch });
			await entered.promise;
			const queued = refreshAuthorizedGrants({ pubky: 'user', dispatch: store.dispatch, forceReload: true });
			const logout = signOutRingFromHomeserver(args(store.dispatch));
			await new Promise(resolve => setImmediate(resolve));
			const signInsBeforeRelease = native.signIn.mock.calls.length;
			release.resolve();
			const [, queuedResult, logoutResult] = await Promise.all([refresh, queued, logout]);
			expect(signInsBeforeRelease).toBe(1);
			expect(logoutResult.isOk()).toBe(true);
			expect(queuedResult.isErr()).toBe(true);
			expect(native.revokeGrant.mock.calls).toEqual([
				['temporary-secret', 'refresh'],
				['temporary-secret', 'temporary'],
			]);
			expect(store.getState().pubkys.user).toEqual(
				expect.objectContaining({ signedUp: false, sessions: [] }),
			);
			expect((await refreshAuthorizedGrants({ pubky: 'user', dispatch: store.dispatch })).isErr()).toBe(true);
			expect(native.signIn).toHaveBeenCalledTimes(2);
			expect((await signInToHomeserver({ ...args(store.dispatch), allowRepublish: false })).isOk()).toBe(
				true,
			);
			expect(store.getState().pubkys.user.signedUp).toBe(true);
		},
	);
	it('does not block refreshes for another pubky while sign-out waits', async () => {
		const store = createStore();
		const entered = deferred<void>();
		const release = deferred<void>();
		native.signIn
			.mockImplementationOnce(async () => {
				entered.resolve();
				await release.promise;
				return ok({ ...temporary, grant_id: 'refresh', grant_secret: 'refresh-secret' });
			})
			.mockResolvedValueOnce(
				ok({ ...temporary, pubky: 'other', grant_id: 'other-root', grant_secret: 'other-secret' }),
			);
		const refresh = listAuthorizedGrants({ pubky: 'user', dispatch: store.dispatch });
		await entered.promise;
		const logout = signOutRingFromHomeserver(args(store.dispatch));
		let otherFinished = false;
		const other = listAuthorizedGrants({ pubky: 'other', dispatch: store.dispatch }).then(result => {
			otherFinished = true;
			return result;
		});
		await new Promise(resolve => setImmediate(resolve));
		const otherFinishedBeforeRelease = otherFinished;
		release.resolve();
		const [, , result] = await Promise.all([refresh, logout, other]);
		expect(otherFinishedBeforeRelease).toBe(true);
		expect(result.isOk()).toBe(true);
		expect(store.getState().pubkys.other.signedUp).toBe(true);
	});
	it('allows refresh again after sign-out fails', async () => {
		const store = createStore();
		native.signIn.mockResolvedValueOnce(err('Offline'));
		expect((await signOutRingFromHomeserver(args(store.dispatch))).isErr()).toBe(true);
		expect((await listAuthorizedGrants({ pubky: 'user', dispatch: store.dispatch })).isOk()).toBe(true);
		expect(store.getState().pubkys.user.signedUp).toBe(true);
	});
});

describe('failed cleanup of an unexpected server grant', () => {
	it('finishes current-server revocation even when multiple older records cannot be cleaned up', async () => {
		const pending = ['missing', 'expired-token', 'offline'].map(id => ({
			id,
			grant_id: id,
			homeserver: STAGING_HOMESERVER,
			capabilities: ['/:rw'],
			created_at: 1,
		}));
		const store = createStore({ sessions: pending });
		(getSessionSecret as jest.Mock).mockImplementation(async ({ sessionId }) =>
			sessionId === 'missing' ? err('Keychain unavailable') : ok(sessionId),
		);
		native.signOut.mockImplementation(async (token: string) =>
			err(token === 'offline' ? 'Server unavailable' : 'Session token expired or invalidated'),
		);
		const result = await signOutRingFromHomeserver(args(store.dispatch));
		expect(result.isOk()).toBe(true);
		if (result.isOk()) expect(result.value.cleanupPending).toBe(true);
		expect(store.getState().pubkys.user).toEqual(
			expect.objectContaining({
				signedUp: false,
				sessions: pending.map(session => ({ ...session, cleanupOnly: true })),
			}),
		);
		expect(native.revokeGrant.mock.calls).toEqual([['temporary-secret', 'temporary']]);
		expect(clearSecrets).toHaveBeenCalledWith({
			pubky: 'user',
			keepSessionIds: pending.map(session => session.id),
		});
	});
	it.each(['error result', 'exception'])(
		'retains cleanup credentials after an %s and revokes the grant on later sign-out',
		async failure => {
			const store = createStore({ signedUp: false });
			native.signIn.mockResolvedValueOnce(
				ok({
					...temporary,
					homeserver: STAGING_HOMESERVER,
					grant_id: 'unexpected',
					grant_secret: 'unexpected-secret',
				}),
			);
			if (failure === 'exception') native.signOut.mockRejectedValueOnce(new Error('Offline'));
			else native.signOut.mockResolvedValueOnce(err('Offline'));
			const result = await signInToHomeserver({ ...args(store.dispatch), allowRepublish: false });
			expect(result.isErr()).toBe(true);
			expect(store.getState().pubkys.user.signedUp).toBe(false);
			const persisted = JSON.parse(JSON.stringify(sanitizePubkySessions(store.getState())));
			expect(persisted.pubkys.user.sessions).toEqual([
				expect.objectContaining({
					grant_id: 'unexpected',
					cleanupOnly: true,
					homeserver: STAGING_HOMESERVER,
				}),
			]);
			expect(JSON.stringify(persisted)).not.toContain('grant_secret');
			expect(saveSecret).toHaveBeenCalledWith({
				pubky: 'user',
				sessionId: 'session-unexpected-secret',
				sessionSecret: 'unexpected-secret',
			});
			store.dispatch({
				type: 'pubky/setPubkyData',
				payload: {
					pubky: 'user',
					data: { homeserver: STAGING_HOMESERVER, signedUp: true, sessions: persisted.pubkys.user.sessions },
				},
			});
			native.signIn.mockResolvedValueOnce(ok({ ...temporary, homeserver: STAGING_HOMESERVER }));
			native.listGrants.mockResolvedValueOnce(
				ok([{ grant_id: 'unexpected' }, { grant_id: 'temporary' }, { grant_id: 'another-app' }]),
			);
			expect(
				(await signOutRingFromHomeserver({ ...args(store.dispatch), homeserver: STAGING_HOMESERVER })).isOk(),
			).toBe(true);
			expect(native.revokeGrant.mock.calls).toEqual([
				['temporary-secret', 'unexpected'],
				['temporary-secret', 'temporary'],
			]);
			expect(store.getState().pubkys.user).toEqual(
				expect.objectContaining({ signedUp: false, sessions: [] }),
			);
		},
	);
	it('does not erase another server’s pending cleanup credentials when that cleanup fails', async () => {
		const pending = {
			id: 'pending',
			grant_id: 'unexpected',
			capabilities: ['/:rw'],
			created_at: 1,
			cleanupOnly: true,
			homeserver: STAGING_HOMESERVER,
		};
		const store = createStore({ sessions: [pending] });
		(getSessionSecret as jest.Mock).mockResolvedValue(ok('unexpected-secret'));
		native.signOut.mockResolvedValueOnce(err('Offline'));
		const result = await signOutRingFromHomeserver(args(store.dispatch));
		expect(result.isOk()).toBe(true);
		if (result.isOk()) expect(result.value.cleanupPending).toBe(true);
		expect(clearSecrets).toHaveBeenCalledWith({ pubky: 'user', keepSessionIds: ['pending'] });
		expect(store.getState().pubkys.user.sessions).toContainEqual(pending);
		expect(store.getState().pubkys.user.signedUp).toBe(false);
		const retry = await signOutRingFromHomeserver(args(store.dispatch));
		expect(retry.isOk()).toBe(true);
		if (retry.isOk()) expect(retry.value.cleanupPending).toBe(false);
		expect(native.signOut).toHaveBeenLastCalledWith('unexpected-secret');
	});
	it.each(['stored grant credential has expired', 'delegated grant credential has expired'])(
		'discards a confirmed expired grant (%s) without blocking current-server sign-out',
		async reason => {
			const old = {
				id: 'expired',
				grant_id: 'expired-A',
				homeserver: STAGING_HOMESERVER,
				capabilities: ['/:rw'],
				created_at: 1,
			};
			const store = createStore({ sessions: [old] });
			native.signOut.mockResolvedValueOnce(err(`Failed to import session: ${reason}`));
			const result = await signOutRingFromHomeserver(args(store.dispatch));
			expect(result.isOk()).toBe(true);
			if (result.isOk()) expect(result.value.cleanupPending).toBe(false);
			expect(store.getState().pubkys.user.sessions).toEqual([]);
			expect(resetSecret).toHaveBeenCalledWith({ pubky: 'user', sessionId: 'expired' });
		},
	);
	it('retains an ambiguous token-expiry error as cleanup-only while finishing current-server sign-out', async () => {
		const old = { id: 'uncertain', grant_id: 'grant-A', capabilities: ['/:rw'], created_at: 1 };
		const store = createStore({ sessions: [old] });
		native.signOut.mockResolvedValueOnce(err('Failed to import session: token expired or revoked'));
		const result = await signOutRingFromHomeserver(args(store.dispatch));
		expect(result.isOk()).toBe(true);
		if (result.isOk()) expect(result.value.cleanupPending).toBe(true);
		expect(store.getState().pubkys.user.sessions).toEqual([{ ...old, cleanupOnly: true }]);
		expect(clearSecrets).toHaveBeenCalledWith({ pubky: 'user', keepSessionIds: ['uncertain'] });
		expect(resetSecret).not.toHaveBeenCalledWith({ pubky: 'user', sessionId: 'uncertain' });
	});
});

describe('sign-out after switching homeservers', () => {
	it('does not retry an already revoked legacy token after a partial current-server failure', async () => {
		const store = createStore({ sessions });
		native.listGrants
			.mockResolvedValueOnce(
				ok([{ grant_id: 'ring-one' }, { grant_id: 'ring-two' }, { grant_id: 'temporary' }]),
			)
			.mockResolvedValueOnce(ok([{ grant_id: 'ring-two' }, { grant_id: 'temporary' }]));
		native.revokeGrant.mockResolvedValueOnce(ok('revoked')).mockResolvedValueOnce(err('Offline'));
		native.signOut.mockResolvedValue(err('Token expired or revoked'));
		expect((await signOutRingFromHomeserver(args(store.dispatch))).isErr()).toBe(true);
		expect(store.getState().pubkys.user.sessions).not.toEqual(
			expect.arrayContaining([expect.objectContaining({ grant_id: 'ring-one' })]),
		);
		expect((await signOutRingFromHomeserver(args(store.dispatch))).isOk()).toBe(true);
		expect(native.signOut).not.toHaveBeenCalled();
	});
	it('records both signup servers and revokes A and B grants before clearing their credentials', async () => {
		const store = createStore({ signedUp: false });
		const keychain = new Map<string, string>();
		const grants = new Map([
			[PRODUCTION_HOMESERVER, new Set(['another-app-A'])],
			[STAGING_HOMESERVER, new Set(['another-app-B'])],
		]);
		const tokens = new Map<string, { homeserver: string; grant_id: string }>();
		const issue = (homeserver: string, grant_id: string) => {
			const session = { ...temporary, homeserver, grant_id, grant_secret: `${grant_id}-secret` };
			grants.get(homeserver)!.add(grant_id);
			tokens.set(session.grant_secret, { homeserver, grant_id });
			return ok(session);
		};
		native.signUp.mockImplementation(async (_secret: string, homeserver: string) =>
			issue(homeserver, homeserver === PRODUCTION_HOMESERVER ? 'ring-A' : 'ring-B'),
		);
		native.signIn.mockImplementation(async () => issue(STAGING_HOMESERVER, 'management-B'));
		saveSecret.mockImplementation(async ({ sessionId, sessionSecret }) => {
			keychain.set(sessionId, sessionSecret);
			return ok('stored');
		});
		(getSessionSecret as jest.Mock).mockImplementation(async ({ sessionId }) =>
			keychain.has(sessionId) ? ok(keychain.get(sessionId)!) : err('Missing secret'),
		);
		resetSecret.mockImplementation(async ({ sessionId }) => {
			keychain.delete(sessionId);
			return ok(true);
		});
		clearSecrets.mockImplementation(async () => {
			keychain.clear();
			return ok(true);
		});
		native.listGrants.mockImplementation(async (token: string) =>
			ok([...grants.get(tokens.get(token)!.homeserver)!].map(grant_id => ({ grant_id }))),
		);
		native.revokeGrant.mockImplementation(async (token: string, id: string) => {
			grants.get(tokens.get(token)!.homeserver)!.delete(id);
			return ok('revoked');
		});
		native.signOut.mockImplementation(async (token: string) => {
			const session = tokens.get(token)!;
			grants.get(session.homeserver)!.delete(session.grant_id);
			return ok('revoked');
		});
		for (const homeserver of [PRODUCTION_HOMESERVER, STAGING_HOMESERVER]) {
			expect(
				(
					await signUpToHomeserver({
						pubky: 'user',
						homeserver,
						secretKey: 'identity-secret',
						dispatch: store.dispatch,
					})
				).isOk(),
			).toBe(true);
		}
		const persisted = JSON.parse(JSON.stringify(sanitizePubkySessions(store.getState())));
		store.dispatch({ type: 'pubky/setPubkyData', payload: { pubky: 'user', data: persisted.pubkys.user } });
		expect(
			(await signOutRingFromHomeserver({ ...args(store.dispatch), homeserver: STAGING_HOMESERVER })).isOk(),
		).toBe(true);
		expect(grants.get(PRODUCTION_HOMESERVER)).toEqual(new Set(['another-app-A']));
		expect(grants.get(STAGING_HOMESERVER)).toEqual(new Set(['another-app-B']));
		expect(keychain.size).toBe(0);
		expect(store.getState().pubkys.user).toEqual(expect.objectContaining({ signedUp: false, sessions: [] }));
		expect(persisted.pubkys.user.sessions).toEqual([
			expect.objectContaining({ grant_id: 'ring-A', homeserver: PRODUCTION_HOMESERVER }),
			expect.objectContaining({ grant_id: 'ring-B', homeserver: STAGING_HOMESERVER }),
		]);
	});
	it.each([PRODUCTION_HOMESERVER, undefined])(
		'retains an ordinary A grant when cleanup fails (recorded server=%s)',
		async homeserver => {
			const old = { id: 'old-A', grant_id: 'ring-A', capabilities: ['/:rw'], created_at: 1, homeserver };
			const store = createStore({ homeserver: STAGING_HOMESERVER, sessions: [old] });
			native.signIn.mockResolvedValue(ok({ ...temporary, homeserver: STAGING_HOMESERVER }));
			native.listGrants.mockResolvedValue(ok([{ grant_id: 'temporary' }, { grant_id: 'another-app-B' }]));
			native.signOut.mockResolvedValueOnce(err('Offline'));
			const result = await signOutRingFromHomeserver({
				...args(store.dispatch),
				homeserver: STAGING_HOMESERVER,
			});
			expect(result.isOk()).toBe(true);
			if (result.isOk()) expect(result.value.cleanupPending).toBe(true);
			expect(clearSecrets).toHaveBeenCalledWith({ pubky: 'user', keepSessionIds: ['old-A'] });
			expect(resetSecret).not.toHaveBeenCalledWith({ pubky: 'user', sessionId: 'old-A' });
			expect(store.getState().pubkys.user.sessions).toContainEqual({ ...old, cleanupOnly: true });
			expect(store.getState().pubkys.user.signedUp).toBe(false);
		},
	);
	it('revokes a legacy unknown-server session with its own token when B does not list its grant', async () => {
		const store = createStore({
			sessions: [{ id: 'legacy', grant_id: 'legacy-A', capabilities: ['/:rw'], created_at: 1 }],
		});
		native.listGrants.mockResolvedValueOnce(ok([{ grant_id: 'temporary' }]));
		(getSessionSecret as jest.Mock).mockResolvedValueOnce(ok('legacy-A-secret'));
		expect((await signOutRingFromHomeserver(args(store.dispatch))).isOk()).toBe(true);
		expect(native.signOut).toHaveBeenCalledWith('legacy-A-secret');
		expect(resetSecret).toHaveBeenCalledWith({ pubky: 'user', sessionId: 'legacy' });
	});
	it('retains an unknown-server record if its secret cannot be read', async () => {
		const old = { id: 'legacy', grant_id: 'legacy-A', capabilities: ['/:rw'], created_at: 1 };
		const store = createStore({ sessions: [old] });
		native.listGrants.mockResolvedValueOnce(ok([{ grant_id: 'temporary' }]));
		(getSessionSecret as jest.Mock).mockResolvedValueOnce(err('Keychain unavailable'));
		const result = await signOutRingFromHomeserver(args(store.dispatch));
		expect(result.isOk()).toBe(true);
		if (result.isOk()) expect(result.value.cleanupPending).toBe(true);
		expect(clearSecrets).toHaveBeenCalledWith({ pubky: 'user', keepSessionIds: ['legacy'] });
		expect(store.getState().pubkys.user.sessions).toContainEqual({ ...old, cleanupOnly: true });
	});
	it('does not retry a revoked A token when a later B request fails', async () => {
		const old = {
			id: 'old-A',
			grant_id: 'ring-A',
			capabilities: ['/:rw'],
			created_at: 1,
			homeserver: STAGING_HOMESERVER,
		};
		const store = createStore({ sessions: [old] });
		native.listGrants.mockResolvedValue(ok([{ grant_id: 'temporary' }]));
		native.revokeGrant.mockResolvedValueOnce(err('Offline'));
		expect((await signOutRingFromHomeserver(args(store.dispatch))).isErr()).toBe(true);
		expect(store.getState().pubkys.user.sessions).not.toContainEqual(old);
		expect(clearSecrets).not.toHaveBeenCalled();
		expect((await signOutRingFromHomeserver(args(store.dispatch))).isOk()).toBe(true);
		expect(native.signOut).toHaveBeenCalledTimes(1);
	});
});

it('revokes only recorded Ring grants and its temporary grant, including expired local session tokens', async () => {
	(getSessionSecret as jest.Mock).mockResolvedValue(err('Expired token'));
	const dispatch = jest.fn();
	const result = await signOutRingFromHomeserver(args(dispatch));
	expect(result.isOk()).toBe(true);
	expect(native.revokeGrant.mock.calls).toEqual([
		['temporary-secret', 'ring-one'],
		['temporary-secret', 'ring-two'],
		['temporary-secret', 'temporary'],
	]);
	expect(clearSecrets).toHaveBeenCalledWith({ pubky: 'user' });
	expect(dispatch).toHaveBeenLastCalledWith({
		type: 'pubky/setPubkyData',
		payload: { pubky: 'user', data: expect.objectContaining({ signedUp: false, sessions: [] }) },
	});
	expect(native.republishHomeserver).not.toHaveBeenCalled();
	expect(native.publish).not.toHaveBeenCalled();
	expect(native.signUp).not.toHaveBeenCalled();
	expect(getSessionSecret).not.toHaveBeenCalled();
});
it('tracks the temporary root grant and preserves local setup on a remote failure', async () => {
	native.revokeGrant.mockResolvedValueOnce(err('Offline'));
	const dispatch = jest.fn();
	const result = await signOutRingFromHomeserver(args(dispatch));
	expect(result.isErr()).toBe(true);
	expect(saveSecret).toHaveBeenCalledWith({
		pubky: 'user',
		sessionId: 'temporary-session',
		sessionSecret: 'temporary-secret',
	});
	expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: 'pubky/addSession' }));
	expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'pubky/setPubkyData' }));
	expect(clearSecrets).not.toHaveBeenCalled();
});
it('can retry after partial revocation without treating already revoked grants as failures', async () => {
	native.revokeGrant.mockResolvedValueOnce(ok('revoked')).mockResolvedValueOnce(err('Offline'));
	expect((await signOutRingFromHomeserver(args())).isErr()).toBe(true);
	native.listGrants.mockResolvedValueOnce(
		ok([{ grant_id: 'ring-two' }, { grant_id: 'temporary' }, { grant_id: 'another-app' }]),
	);
	native.revokeGrant.mockClear();
	expect((await signOutRingFromHomeserver(args())).isOk()).toBe(true);
	expect(native.revokeGrant.mock.calls).toEqual([
		['temporary-secret', 'ring-two'],
		['temporary-secret', 'temporary'],
	]);
});
it('does not clear local setup if credential cleanup fails', async () => {
	clearSecrets.mockResolvedValueOnce(err('Keychain unavailable'));
	const dispatch = jest.fn();
	expect((await signOutRingFromHomeserver(args(dispatch))).isErr()).toBe(true);
	expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'pubky/setPubkyData' }));
});
it('does not republish a mapping or revoke grants if sign-in fails', async () => {
	native.signIn.mockResolvedValueOnce(err('Offline'));
	expect((await signOutRingFromHomeserver(args())).isErr()).toBe(true);
	expect(native.republishHomeserver).not.toHaveBeenCalled();
	expect(native.revokeGrant).not.toHaveBeenCalled();
});
it('retries sign-out sign-in on transient homeserver resolution misses without republishing', async () => {
	jest.useFakeTimers();
	try {
		const resolveMiss =
			'Failed to sign in: Request failed: Invalid request/URI: could not resolve homeserver for user';
		native.signIn.mockResolvedValueOnce(err(resolveMiss)).mockResolvedValueOnce(ok(temporary));
		const store = createStore();
		const pending = signOutRingFromHomeserver(args(store.dispatch));
		await jest.advanceTimersByTimeAsync(1500);
		const result = await pending;
		expect(result.isOk()).toBe(true);
		expect(native.signIn).toHaveBeenCalledTimes(2);
		expect(native.republishHomeserver).not.toHaveBeenCalled();
	} finally {
		jest.useRealTimers();
	}
});
it('follows a changed public mapping, ends old sessions through their own tokens, and never republishes', async () => {
	const old = {
		id: 'old-A',
		grant_id: 'ring-A',
		homeserver: PRODUCTION_HOMESERVER,
		created_at: 1,
		capabilities: ['/:rw'],
	};
	const store = createStore({ sessions: [old] });
	native.signIn.mockResolvedValueOnce(ok({ ...temporary, homeserver: STAGING_HOMESERVER }));
	native.listGrants.mockResolvedValueOnce(ok([{ grant_id: 'temporary' }, { grant_id: 'another-app-B' }]));
	(getSessionSecret as jest.Mock).mockResolvedValueOnce(ok('old-A-secret'));
	const result = await signOutRingFromHomeserver(args(store.dispatch));
	expect(result.isOk()).toBe(true);
	if (result.isOk()) expect(result.value).toEqual({ homeserver: STAGING_HOMESERVER, cleanupPending: false });
	expect(native.signOut).toHaveBeenCalledWith('old-A-secret');
	expect(native.revokeGrant.mock.calls).toEqual([['temporary-secret', 'temporary']]);
	expect(store.getState().pubkys.user).toEqual(
		expect.objectContaining({
			homeserver: STAGING_HOMESERVER,
			lastKnownHomeserver: STAGING_HOMESERVER,
			signedUp: false,
			sessions: [],
		}),
	);
	expect(native.republishHomeserver).not.toHaveBeenCalled();
	expect(native.signUp).not.toHaveBeenCalled();
});
it('does not manage an adopted key’s sessions', async () => {
	data.mockReturnValue({ ...defaultPubkyState, sourceApp: 'to.bitkit' });
	expect((await signOutRingFromHomeserver(args())).isErr()).toBe(true);
	expect(native.signIn).not.toHaveBeenCalled();
});

describe('reconnecting without changing the public mapping', () => {
	it('stores a Ring session after signing into the expected server', async () => {
		const dispatch = jest.fn();
		const result = await signInToHomeserver({ ...args(dispatch), allowRepublish: false });
		expect(result.isOk()).toBe(true);
		expect(saveSecret).toHaveBeenCalled();
		expect(dispatch).toHaveBeenLastCalledWith({
			type: 'pubky/setSignedUp',
			payload: { pubky: 'user', signedUp: true },
		});
		expect(native.signUp).not.toHaveBeenCalled();
		expect(native.republishHomeserver).not.toHaveBeenCalled();
	});
	it('sets the Dispatch signer up again at the first sign-in on this device only', async () => {
		native.signIn.mockResolvedValueOnce(err('Offline'));
		await signInToHomeserver({ ...args(), allowRepublish: false });
		data.mockReturnValue({ ...defaultPubkyState, signedUp: true });
		await signInToHomeserver({ ...args(), allowRepublish: false });
		expect(restoreDispatch).not.toHaveBeenCalled();
		data.mockReturnValue({ ...defaultPubkyState, signedUp: false });
		await signInToHomeserver({ ...args(), allowRepublish: false });
		expect(jest.mocked(restoreDispatch).mock.calls).toEqual([['user', 'identity-secret']]);
	});
	it('returns a network error without signup or republishing', async () => {
		native.signIn.mockResolvedValueOnce(err('Offline'));
		expect((await signInToHomeserver({ ...args(), allowRepublish: false })).isErr()).toBe(true);
		expect(native.signIn).toHaveBeenCalledTimes(1);
		expect(saveSecret).not.toHaveBeenCalled();
		expect(native.republishHomeserver).not.toHaveBeenCalled();
		expect(native.signUp).not.toHaveBeenCalled();
	});
	it('does not retry homeserver HTTP errors whose body mentions resolution failure', async () => {
		native.signIn.mockResolvedValueOnce(
			err('Server responded with an error: 404 Not Found - could not resolve homeserver'),
		);
		expect((await signInToHomeserver({ ...args(), allowRepublish: false })).isErr()).toBe(true);
		expect(native.signIn).toHaveBeenCalledTimes(1);
	});
	it('retries read-only sign-in after transient homeserver resolution misses without republishing', async () => {
		jest.useFakeTimers();
		try {
			const resolveMiss =
				'Failed to sign in: Request failed: Invalid request/URI: could not resolve homeserver for user';
			native.signIn
				.mockResolvedValueOnce(err(resolveMiss))
				.mockResolvedValueOnce(err(resolveMiss))
				.mockResolvedValueOnce(ok(temporary));
			const dispatch = jest.fn();
			const pending = signInToHomeserver({ ...args(dispatch), allowRepublish: false });
			await jest.advanceTimersByTimeAsync(4500);
			const result = await pending;
			expect(result.isOk()).toBe(true);
			expect(native.signIn).toHaveBeenCalledTimes(3);
			expect(native.republishHomeserver).not.toHaveBeenCalled();
			expect(native.signUp).not.toHaveBeenCalled();
		} finally {
			jest.useRealTimers();
		}
	});
	it('returns the resolution error after exhausting retries without republishing', async () => {
		jest.useFakeTimers();
		try {
			const resolveMiss =
				'Failed to sign in: Request failed: Invalid request/URI: could not resolve homeserver for user';
			native.signIn.mockResolvedValue(err(resolveMiss));
			const pending = signInToHomeserver({ ...args(), allowRepublish: false });
			await jest.advanceTimersByTimeAsync(10000);
			const result = await pending;
			expect(result.isErr()).toBe(true);
			expect(native.signIn).toHaveBeenCalledTimes(3);
			expect(native.republishHomeserver).not.toHaveBeenCalled();
			expect(saveSecret).not.toHaveBeenCalled();
		} finally {
			jest.useRealTimers();
		}
	});
	it('cleans up a session if the public mapping has changed to a different server', async () => {
		native.signIn.mockResolvedValueOnce(ok({ ...temporary, homeserver: `pubky://${STAGING_HOMESERVER}` }));
		const dispatch = jest.fn();
		const result = await signInToHomeserver({ ...args(dispatch), allowRepublish: false });
		expect(result.isErr()).toBe(true);
		if (!result.isErr()) throw new Error('Expected a homeserver mismatch');
		expect(result.error).toBeInstanceOf(HomeserverChangedError);
		expect(result.error).toEqual(expect.objectContaining({ homeserver: STAGING_HOMESERVER }));
		expect(native.signOut).toHaveBeenCalledWith('temporary-secret');
		expect(saveSecret).not.toHaveBeenCalled();
		expect(dispatch).not.toHaveBeenCalled();
		expect(native.signIn).toHaveBeenCalledTimes(1);
		expect(native.republishHomeserver).not.toHaveBeenCalled();
		expect(native.signUp).not.toHaveBeenCalled();
	});
	it('does not offer a malformed returned server as a replacement', async () => {
		native.signIn.mockResolvedValueOnce(ok({ ...temporary, homeserver: 'invalid-key' }));
		const result = await signInToHomeserver({ ...args(), allowRepublish: false });
		expect(result.isErr()).toBe(true);
		if (!result.isErr()) throw new Error('Expected an invalid homeserver error');
		expect(result.error).not.toBeInstanceOf(HomeserverChangedError);
		expect(native.signOut).toHaveBeenCalledWith('temporary-secret');
		expect(saveSecret).not.toHaveBeenCalled();
	});
});

// An import goes on in the background.
const settled = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

describe('saving an imported key', () => {
	const save = savePubkySecrets as jest.Mock;
	const importKey = (dispatch: Dispatch) => importPubky({ secretKey: 'identity-secret', dispatch });
	const types = (dispatch: jest.Mock): string[] => dispatch.mock.calls.map(([action]) => action.type);
	beforeEach(() => {
		native.getPublicKeyFromSecretKey.mockResolvedValue(ok({ public_key: 'user' }));
		native.getHomeserver.mockResolvedValue(ok(PRODUCTION_HOMESERVER));
		native.get.mockResolvedValue(err('no profile'));
	});

	it('is done only once the keychain write is verified', async () => {
		const { promise, resolve } = deferred<unknown>();
		save.mockImplementationOnce(({ confirm }) => promise.then(confirm));
		const dispatch = jest.fn();
		const done = jest.fn();
		const importing = importKey(dispatch).then(done);
		await settled();
		expect(done).not.toHaveBeenCalled();
		expect(dispatch).not.toHaveBeenCalled();
		expect(native.signIn).not.toHaveBeenCalled();

		resolve(ok(undefined));
		await importing;
		expect(done.mock.calls[0][0].isOk()).toBe(true);
		expect(types(dispatch)).toEqual(expect.arrayContaining(['pubky/addPubky', 'pubky/addProcessing']));
		expect(publishOwnedPubky).toHaveBeenCalledWith('user', 'identity-secret');
	});

	it.each([
		{ failure: 'returns an error', fail: async () => err('Keychain unavailable') },
		{
			failure: 'throws',
			fail: async () => {
				throw new Error('Keychain unavailable');
			},
		},
	])('fails and adds nothing when the write $failure', async ({ fail }) => {
		data.mockReturnValue(undefined);
		save.mockImplementationOnce(fail);
		const dispatch = jest.fn();
		const res = await importKey(dispatch);
		expect(res.isErr() && res.error.message).toBe('pubkyErrors.failedToSaveToKeychain');
		await settled();
		expect(dispatch).not.toHaveBeenCalled();
		expect(native.signIn).not.toHaveBeenCalled();
		expect(publishOwnedPubky).not.toHaveBeenCalled();
	});

	it('keeps the link to Bitkit until the key is saved, and when saving it fails', async () => {
		const store = createStore({ sourceApp: 'to.bitkit', name: 'pubky #1 (Bitkit)' });
		const linked = store.getState().pubkys.user;
		const { promise, resolve } = deferred<unknown>();
		save.mockReturnValueOnce(promise);
		const importing = importKey(store.dispatch);
		await settled();
		expect(store.getState().pubkys.user).toEqual(linked);

		resolve(err('Keychain unavailable'));
		expect((await importing).isErr()).toBe(true);
		await settled();
		expect(store.getState().pubkys.user).toEqual(linked);

		expect((await importKey(store.dispatch)).isOk()).toBe(true);
		expect(store.getState().pubkys.user.sourceApp).toBeUndefined();
	});

	it('keeps a pubky Ring already holds, and its key, when importing it again fails', async () => {
		const store = createStore();
		const held = store.getState().pubkys.user;
		save.mockResolvedValueOnce(err('Keychain unavailable'));
		expect((await importKey(store.dispatch)).isErr()).toBe(true);
		await settled();
		expect(store.getState().pubkys.user).toEqual(held);
	});

	it.each([
		['before the key was saved', [true]],
		['while the key was saved', [false, true]],
	])('fails without bringing the pubky back when Ring was wiped %s', async (_, wiped) => {
		for (const answer of wiped) {
			(isKeychainWipeActiveOrCompleted as jest.Mock).mockReturnValueOnce(answer);
		}
		const dispatch = jest.fn();
		expect((await importKey(dispatch)).isErr()).toBe(true);
		await settled();
		expect(dispatch).not.toHaveBeenCalled();
		expect(publishOwnedPubky).not.toHaveBeenCalled();
	});
});

describe('homeserver discovery during import', () => {
	beforeEach(() => {
		native.getPublicKeyFromSecretKey.mockResolvedValue(ok({ public_key: 'user' }));
	});
	it('is done before the homeserver answers, and shows that it still connects', async () => {
		const homeserver = 'y'.repeat(52);
		let answer: (value: unknown) => void = () => undefined;
		native.getHomeserver.mockReturnValueOnce(
			new Promise(resolve => {
				answer = resolve;
			}),
		);
		native.signIn.mockResolvedValueOnce(ok({ ...temporary, homeserver }));
		const dispatch = jest.fn();
		expect((await importPubky({ secretKey: 'identity-secret', dispatch })).isOk()).toBe(true);
		const types = (): string[] => dispatch.mock.calls.map(([action]) => action.type);
		expect(types()).toEqual(expect.arrayContaining(['pubky/addPubky', 'pubky/addProcessing']));
		expect(types()).not.toContain('pubky/removeProcessing');
		expect(native.signIn).not.toHaveBeenCalled();
		answer(ok(homeserver));
		await settled();
		expect(native.signIn).toHaveBeenCalledTimes(1);
		expect(types().at(-1)).toBe('pubky/removeProcessing');
	});
	it.each(['lookup', 'sign-in'])('is over once Ring signs out while it is held at the %s', async phase => {
		const store = createStore();
		const entered = deferred<void>();
		const release = deferred<void>();
		const hold = async <T>(at: string, answer: T): Promise<T> => {
			if (at !== phase) return answer;
			entered.resolve();
			await release.promise;
			return answer;
		};
		native.getHomeserver.mockImplementation(() => hold('lookup', ok(PRODUCTION_HOMESERVER)));
		const imported = { ...temporary, grant_id: 'imported', grant_secret: 'imported-secret' };
		native.signIn.mockImplementation(async () => {
			// The first one is the import's while nothing else signs in before it.
			const isImport = native.signIn.mock.calls.length === 1;
			return isImport ? hold('sign-in', ok(imported)) : ok(temporary);
		});
		native.listGrants.mockImplementation(async () =>
			ok(['imported', 'temporary', 'another-app'].map(grant_id => ({ grant_id }))),
		);
		native.get.mockResolvedValue(err('no profile'));
		await importPubky({ secretKey: 'identity-secret', dispatch: store.dispatch });
		await entered.promise;
		const signingOut = signOutRingFromHomeserver(args(store.dispatch));
		await settled();
		release.resolve();
		expect((await signingOut).isOk()).toBe(true);
		await settled();
		expect(store.getState().pubkys.user).toEqual(
			expect.objectContaining({ signedUp: false, sessions: [] }),
		);
	});
	it('leaves a pubky deleted meanwhile alone', async () => {
		native.getHomeserver.mockImplementationOnce(async () => {
			data.mockReturnValue(undefined);
			return ok('y'.repeat(52));
		});
		const dispatch = jest.fn();
		await importPubky({ secretKey: 'identity-secret', dispatch });
		await settled();
		expect(native.signIn).not.toHaveBeenCalled();
		expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'pubky/setHomeserver' }));
	});
	it.each([
		[
			'signing in',
			() =>
				native.signIn.mockImplementationOnce(async () => {
					data.mockReturnValue(undefined);
					return ok(temporary);
				}),
		],
		[
			'saving the session',
			() =>
				saveSecret.mockImplementationOnce(async () => {
					data.mockReturnValue(undefined);
					return ok('stored');
				}),
		],
	])('keeps no session of a pubky deleted while %s', async (_, deleteMeanwhile) => {
		deleteMeanwhile();
		native.getHomeserver.mockResolvedValueOnce(ok(PRODUCTION_HOMESERVER));
		const dispatch = jest.fn();
		await importPubky({ secretKey: 'identity-secret', dispatch });
		await settled();
		for (const [{ sessionId }] of saveSecret.mock.calls) {
			expect(dispatch).toHaveBeenCalledWith({
				type: 'pubky/addSessionToClear',
				payload: { pubky: 'user', sessionId },
			});
		}
		expect(native.signOut).toHaveBeenCalledWith('temporary-secret');
		expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'pubky/addSession' }));
		expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'pubky/setSignedUp' }));
	});
	it('stores the imported key before signing into its discovered homeserver', async () => {
		const homeserver = 'y'.repeat(52);
		native.getHomeserver.mockResolvedValueOnce(ok(homeserver));
		native.signIn.mockResolvedValueOnce(ok({ ...temporary, homeserver }));
		const dispatch = jest.fn();
		expect((await importPubky({ secretKey: 'identity-secret', dispatch })).isOk()).toBe(true);
		await settled();
		expect(dispatch).toHaveBeenCalledWith({
			type: 'pubky/setHomeserver',
			payload: { pubky: 'user', homeserver },
		});
		const addedAt = dispatch.mock.calls.findIndex(([action]) => action.type === 'pubky/addPubky');
		expect(dispatch.mock.invocationCallOrder[addedAt]).toBeLessThan(
			native.signIn.mock.invocationCallOrder[0],
		);
		expect(native.signUp).not.toHaveBeenCalled();
		expect(native.republishHomeserver).not.toHaveBeenCalled();
	});
	it.each(['No homeserver found for this public key', 'Failed to get homeserver: timeout'])(
		'keeps the key imported without inventing a server or signing in when lookup returns %s',
		async message => {
			native.getHomeserver.mockResolvedValueOnce(err(message));
			const dispatch = jest.fn();
			expect((await importPubky({ secretKey: 'identity-secret', dispatch })).isOk()).toBe(true);
			await settled();
			expect(native.signIn).not.toHaveBeenCalled();
			expect(native.signUp).not.toHaveBeenCalled();
			expect(native.republishHomeserver).not.toHaveBeenCalled();
			expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'pubky/setHomeserver' }));
		},
	);
});

describe('default names for new keys', () => {
	it('stores an imported key under the lowest free default name until a usable profile name replaces it', async () => {
		native.getPublicKeyFromSecretKey.mockResolvedValue(ok({ public_key: 'user' }));
		(getAllPubkysFromStore as jest.Mock).mockReturnValue({
			first: { ...defaultPubkyState, name: 'pubky #1' },
			third: { ...defaultPubkyState, name: 'pubky #3' },
		});
		const importWithProfileName = async (profileName: unknown, renamed?: string) => {
			native.getHomeserver.mockResolvedValueOnce(ok(PRODUCTION_HOMESERVER));
			native.signIn.mockResolvedValueOnce(ok(temporary));
			native.get.mockImplementationOnce(async () => {
				if (renamed) data.mockReturnValue({ ...defaultPubkyState, name: renamed });
				return ok(JSON.stringify({ name: profileName }));
			});
			const dispatch = jest.fn();
			expect((await importPubky({ secretKey: 'identity-secret', dispatch })).isOk()).toBe(true);
			await settled();
			expect(dispatch).toHaveBeenCalledWith({
				type: 'pubky/addPubky',
				payload: expect.objectContaining({ pubky: 'user', name: 'pubky #2' }),
			});
			return dispatch.mock.calls
				.map(([action]) => action)
				.filter(action => action.type === 'pubky/setPubkyData' && 'name' in action.payload.data)
				.map(action => action.payload.data.name);
		};

		expect(await importWithProfileName('  Alice ')).toEqual(['Alice']);
		// Another key's number, a blank name and a non-string name all keep the allocated "pubky #2".
		for (const rejected of ['Pubky #3', '   ', 42]) {
			expect(await importWithProfileName(rejected)).toEqual([]);
		}
		// The user named it while the profile was loading.
		expect(await importWithProfileName('Alice', 'Mine')).toEqual([]);
		(getAllPubkysFromStore as jest.Mock).mockReturnValue({});
	});
});

describe('signing in to an existing account on another homeserver', () => {
	// The key is mapped to staging; the user signs in to production (`temporary` is a production session).
	const moveArgs = (dispatch: Dispatch) => ({
		pubky: 'user',
		homeserver: PRODUCTION_HOMESERVER,
		secretKey: 'identity-secret',
		dispatch,
	});
	const user = (store: ReturnType<typeof createStore>) =>
		(store.getState() as typeof initialState).pubkys.user;
	beforeEach(() => {
		native.getHomeserver.mockResolvedValue(ok(STAGING_HOMESERVER));
	});

	it('repoints the record, saves the session, and only then updates Ring', async () => {
		const store = createStore({ homeserver: STAGING_HOMESERVER, sessions: [] });
		const result = await signInToOtherHomeserver(moveArgs(store.dispatch));
		expect(result.isOk()).toBe(true);
		expect(native.republishHomeserver.mock.calls).toEqual([['identity-secret', PRODUCTION_HOMESERVER]]);
		expect(user(store).homeserver).toBe(PRODUCTION_HOMESERVER);
		expect(user(store).sessions.map(session => session.id)).toEqual(['temporary-session']);
		expect(restoreDispatch).toHaveBeenCalledWith('user', 'identity-secret');
	});

	it("restores the live mapping, not Ring's stored one, when sign-in fails", async () => {
		// Ring's stored homeserver is stale (production); the live record, set by another client, names staging.
		const store = createStore({ homeserver: PRODUCTION_HOMESERVER, sessions: [] });
		native.signIn.mockResolvedValue(err('Offline'));
		const result = await signInToOtherHomeserver(moveArgs(store.dispatch));
		expect(result.isErr() && result.error.message).toBe('Offline');
		expect(native.republishHomeserver.mock.calls).toEqual([
			['identity-secret', PRODUCTION_HOMESERVER],
			['identity-secret', STAGING_HOMESERVER],
		]);
		expect(user(store).homeserver).toBe(PRODUCTION_HOMESERVER);
		expect(user(store).sessions).toEqual([]);
	});

	it('restores the record and leaves Ring unchanged when the session secret cannot be saved', async () => {
		const store = createStore({ homeserver: STAGING_HOMESERVER, sessions: [] });
		saveSecret.mockResolvedValue(err('Keychain unavailable'));
		const result = await signInToOtherHomeserver(moveArgs(store.dispatch));
		expect(result.isErr()).toBe(true);
		expect(native.signOut).toHaveBeenCalledWith('temporary-secret');
		expect(native.republishHomeserver.mock.calls.at(-1)).toEqual(['identity-secret', STAGING_HOMESERVER]);
		expect(user(store).homeserver).toBe(STAGING_HOMESERVER);
		expect(user(store).sessions).toEqual([]);
	});

	it('reports a failed restore instead of hiding it', async () => {
		const store = createStore({ homeserver: STAGING_HOMESERVER, sessions: [] });
		native.signIn.mockResolvedValue(err('Offline'));
		native.republishHomeserver
			.mockResolvedValueOnce(ok('published'))
			.mockResolvedValueOnce(err('relay down'));
		const result = await signInToOtherHomeserver(moveArgs(store.dispatch));
		expect(result.isErr() && result.error.message).toBe('Offline. homeservers.recordNotRestored');
		expect(user(store).homeserver).toBe(STAGING_HOMESERVER);
	});

	it('marks only a 404 from sign-in as a missing account', async () => {
		const store = createStore({ homeserver: STAGING_HOMESERVER, sessions: [] });
		native.signIn.mockResolvedValue(
			err(
				'Failed to sign in: Request failed: Server responded with an error: 404 Not Found - User not found',
			),
		);
		const signIn404 = await signInToOtherHomeserver(moveArgs(store.dispatch));
		expect(signIn404.isErr() && signIn404.error).toBeInstanceOf(NoAccountError);

		native.republishHomeserver
			.mockResolvedValueOnce(err('Server responded with an error: 404 Not Found'))
			.mockResolvedValueOnce(ok('restored'));
		const publish404 = await signInToOtherHomeserver(moveArgs(store.dispatch));
		expect(publish404.isErr()).toBe(true);
		expect(publish404.isErr() && publish404.error).not.toBeInstanceOf(NoAccountError);

		native.signIn.mockResolvedValueOnce(
			err('Server responded with an error: 503 Service Unavailable - upstream 404 Not Found'),
		);
		const body404 = await signInToOtherHomeserver(moveArgs(store.dispatch));
		expect(body404.isErr()).toBe(true);
		expect(body404.isErr() && body404.error).not.toBeInstanceOf(NoAccountError);

		native.signIn.mockResolvedValueOnce(
			err(
				'Failed to sign in: Request failed: Server responded with an error: 503 Service Unavailable - Server responded with an error: 404 Not Found',
			),
		);
		const quotedSdk404 = await signInToOtherHomeserver(moveArgs(store.dispatch));
		expect(quotedSdk404.isErr()).toBe(true);
		expect(quotedSdk404.isErr() && quotedSdk404.error).not.toBeInstanceOf(NoAccountError);
	});

	it('serializes with grant refresh so a failed switch cannot leave Ring pointing at the target', async () => {
		const store = createStore({ homeserver: STAGING_HOMESERVER, sessions: [] });
		let publishedHomeserver = STAGING_HOMESERVER;
		native.republishHomeserver.mockImplementation(async (_secret: string, homeserver: string) => {
			publishedHomeserver = homeserver;
			return ok('published');
		});
		let releaseSwitchSignIn!: (value: ReturnType<typeof err>) => void;
		let switchEnteredSignIn!: () => void;
		const enteredSignIn = new Promise<void>(resolve => {
			switchEnteredSignIn = resolve;
		});
		native.signIn
			.mockImplementationOnce(
				() =>
					new Promise(resolve => {
						switchEnteredSignIn();
						releaseSwitchSignIn = resolve;
					}),
			)
			.mockImplementation(async () => ok({ ...temporary, homeserver: publishedHomeserver }));

		const switching = signInToOtherHomeserver(moveArgs(store.dispatch));
		await enteredSignIn;
		const refreshing = listAuthorizedGrants({ pubky: 'user', dispatch: store.dispatch });
		await new Promise(resolve => setTimeout(resolve, 0));
		// Grant refresh must wait for the in-flight switch instead of calling signIn while repointed.
		expect(native.signIn).toHaveBeenCalledTimes(1);

		releaseSwitchSignIn(err('Offline'));
		const [switchRes, refreshRes] = await Promise.all([switching, refreshing]);
		expect(switchRes.isErr()).toBe(true);
		expect(refreshRes.isOk()).toBe(true);
		expect(user(store).homeserver).toBe(STAGING_HOMESERVER);
		expect(native.republishHomeserver.mock.calls).toEqual([
			['identity-secret', PRODUCTION_HOMESERVER],
			['identity-secret', STAGING_HOMESERVER],
		]);
	});

	it('skips republish and restore when the live record already points to the destination', async () => {
		const store = createStore({ homeserver: STAGING_HOMESERVER, sessions: [] });
		native.getHomeserver.mockResolvedValue(ok(PRODUCTION_HOMESERVER));
		const success = await signInToOtherHomeserver(moveArgs(store.dispatch));
		expect(success.isOk()).toBe(true);
		expect(native.republishHomeserver).not.toHaveBeenCalled();
		expect(user(store).homeserver).toBe(PRODUCTION_HOMESERVER);

		native.signIn.mockResolvedValue(err('Offline'));
		const failure = await signInToOtherHomeserver(moveArgs(store.dispatch));
		expect(failure.isErr() && failure.error.message).toBe('Offline');
		expect(native.republishHomeserver).not.toHaveBeenCalled();
	});

	it('does not overwrite a concurrent move to a third homeserver on sign-in mismatch', async () => {
		const thirdServer = 'y'.repeat(52);
		const store = createStore({ homeserver: STAGING_HOMESERVER, sessions: [] });
		native.signIn.mockResolvedValue(ok({ ...temporary, homeserver: thirdServer }));
		const result = await signInToOtherHomeserver(moveArgs(store.dispatch));
		expect(result.isErr()).toBe(true);
		expect(native.signOut).toHaveBeenCalledWith('temporary-secret');
		expect(native.republishHomeserver.mock.calls).toEqual([['identity-secret', PRODUCTION_HOMESERVER]]);
		expect(user(store).homeserver).toBe(STAGING_HOMESERVER);
	});

	it('does not repoint anything when the live mapping cannot be read', async () => {
		const store = createStore({ homeserver: STAGING_HOMESERVER, sessions: [] });
		native.getHomeserver.mockResolvedValue(err('Failed to get homeserver: timeout'));
		const result = await signInToOtherHomeserver(moveArgs(store.dispatch));
		expect(result.isErr()).toBe(true);
		expect(native.republishHomeserver).not.toHaveBeenCalled();
		expect(native.signIn).not.toHaveBeenCalled();
	});

	it('has nothing to restore for a key without a record', async () => {
		const store = createStore({ homeserver: '', signedUp: false, sessions: [] });
		native.getHomeserver.mockResolvedValue(err('No homeserver found for this public key'));
		native.signIn.mockResolvedValue(err('Offline'));
		await signInToOtherHomeserver(moveArgs(store.dispatch));
		expect(native.republishHomeserver.mock.calls).toEqual([['identity-secret', PRODUCTION_HOMESERVER]]);
	});
});
