import { err, ok } from '@synonymdev/result';
import {
	refreshAuthorizedGrants,
	refreshAuthorizedGrantsAfterAuthorization,
	showChangedApps,
	syncAuthorizedGrantsAfterAuth,
} from '../src/utils/authorizedGrants.ts';
import { enrolledDispatchApps, forgetRevokedApp, settledRevocations } from '../src/utils/dispatch.ts';
import { paykitOnlyGrant } from '../src/utils/grantOrder.ts';
import { listAuthorizedGrants, revokeAuthorizedGrant } from '../src/utils/pubky.ts';
import { waitForSheetToClose } from '../src/sheets/sheetNavigation.tsx';
import { canManagePubkyGrantsFromStore, getAuthorizedGrantsEntryFromStore } from '../src/utils/store-helpers.ts';
import {
	incrementAuthorizedGrantCount,
	loadAuthorizedGrantsFailed,
	loadAuthorizedGrantsStarted,
	loadAuthorizedGrantsSucceeded,
	removeAuthorizedGrant,
	type AuthorizedGrantsStatus,
} from '../src/store/slices/authorizedGrantsSlice.ts';

jest.mock('../src/utils/pubky.ts', () => ({
	listAuthorizedGrants: jest.fn(),
	revokeAuthorizedGrant: jest.fn(),
}));

jest.mock('../src/utils/dispatch.ts', () => ({
	enrolledDispatchApps: jest.fn(),
	forgetRevokedApp: jest.fn(),
	settledRevocations: jest.fn(() => []),
}));
jest.mock('../src/i18n', () => ({ __esModule: true, default: { t: (key: string) => key } }));

jest.mock('../src/utils/store-helpers.ts', () => ({
	canManagePubkyGrantsFromStore: jest.fn(() => true),
	getAuthorizedGrantsEntryFromStore: jest.fn(),
}));

jest.mock('../src/sheets/sheetNavigation.tsx', () => ({ waitForSheetToClose: jest.fn(async () => undefined) }));

jest.mock('../src/store/slices/authorizedGrantsSlice.ts', () => ({
	incrementAuthorizedGrantCount: jest.fn(payload => ({ type: 'authorizedGrants/increment', payload })),
	loadAuthorizedGrantsFailed: jest.fn(payload => ({ type: 'authorizedGrants/failed', payload })),
	loadAuthorizedGrantsStarted: jest.fn(payload => ({ type: 'authorizedGrants/started', payload })),
	loadAuthorizedGrantsSucceeded: jest.fn(payload => ({ type: 'authorizedGrants/succeeded', payload })),
	removeAuthorizedGrant: jest.fn(payload => ({ type: 'authorizedGrants/removed', payload })),
}));

const listAuthorizedGrantsMock = listAuthorizedGrants as jest.MockedFunction<typeof listAuthorizedGrants>;
const canManagePubkyGrantsFromStoreMock = canManagePubkyGrantsFromStore as jest.MockedFunction<
	typeof canManagePubkyGrantsFromStore
>;

const grant = {
	grant_id: 'grant-1',
	client_id: 'example.app',
	capabilities: '/pub/example.app/:rw',
	issued_at: 1,
	expires_at: 2,
};

describe('refreshAuthorizedGrants', () => {
	beforeEach(() => {
		jest.clearAllMocks();
		canManagePubkyGrantsFromStoreMock.mockReturnValue(true);
		jest.mocked(enrolledDispatchApps).mockResolvedValue({ apps: [], isComplete: true });
	});

	it('stores the filtered grant list for Home and Pubky Detail', async () => {
		listAuthorizedGrantsMock.mockResolvedValue(ok({ grants: [grant], sessionId: 'ring-session' }));
		const dispatch = jest.fn();

		const result = await refreshAuthorizedGrants({ pubky: 'user-pubky', dispatch });

		expect(result.isOk()).toBe(true);
		expect(loadAuthorizedGrantsStarted).toHaveBeenCalledWith({
			pubky: 'user-pubky',
			requestId: expect.any(Number),
		});
		expect(loadAuthorizedGrantsSucceeded).toHaveBeenCalledWith({
			pubky: 'user-pubky',
			requestId: expect.any(Number),
			grants: [grant],
			sessionId: 'ring-session',
		});
		expect(dispatch).toHaveBeenCalledTimes(2);
	});

	it('adds an app that never used its approval, once and only without a grant', async () => {
		listAuthorizedGrantsMock.mockResolvedValue(ok({ grants: [grant], sessionId: 'ring-session' }));
		jest.mocked(enrolledDispatchApps).mockResolvedValue({
			apps: ['shop.example', 'example.app'],
			isComplete: true,
		});

		const result = await refreshAuthorizedGrants({ pubky: 'user-pubky', dispatch: jest.fn() });

		expect(loadAuthorizedGrantsSucceeded).toHaveBeenCalledWith(
			expect.objectContaining({ grants: [grant, paykitOnlyGrant('shop.example')] }),
		);
		// What the caller waits for is the Homeserver's list.
		expect(result.isOk() && result.value.grants).toEqual([grant]);
	});

	it('keeps the apps Ring could read, and says that some may be missing', async () => {
		listAuthorizedGrantsMock.mockResolvedValue(ok({ grants: [grant], sessionId: 'ring-session' }));
		jest.mocked(enrolledDispatchApps).mockResolvedValue({ apps: ['shop.example'], isComplete: false });

		await refreshAuthorizedGrants({ pubky: 'user-pubky', dispatch: jest.fn() });

		expect(loadAuthorizedGrantsSucceeded).toHaveBeenCalledWith(
			expect.objectContaining({
				grants: [grant, paykitOnlyGrant('shop.example')],
				error: 'grants.paykitUnavailable',
			}),
		);
	});

	it.each([[[grant]], [[]]])(
		'lists the grants and says so when the enrolled apps cannot be read: %j',
		async grants => {
			listAuthorizedGrantsMock.mockResolvedValue(ok({ grants, sessionId: 'ring-session' }));
			jest.mocked(enrolledDispatchApps).mockResolvedValue({ apps: [], isComplete: false });

			await refreshAuthorizedGrants({ pubky: 'user-pubky', dispatch: jest.fn() });

			expect(loadAuthorizedGrantsSucceeded).toHaveBeenCalledWith(
				expect.objectContaining({ grants, error: 'grants.paykitUnavailable' }),
			);
		},
	);

	it('stores the grants in display order', async () => {
		const older = { ...grant, grant_id: 'older', issued_at: 10 };
		const newer = { ...grant, grant_id: 'newer', issued_at: 20 };
		listAuthorizedGrantsMock.mockResolvedValue(ok({ grants: [older, newer], sessionId: 'ring-session' }));

		await refreshAuthorizedGrants({ pubky: 'user-pubky', dispatch: jest.fn() });

		expect(loadAuthorizedGrantsSucceeded).toHaveBeenCalledWith(
			expect.objectContaining({ grants: [newer, older] }),
		);
	});

	it('records a refresh failure without replacing the cached list', async () => {
		const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
		const reason = 'Pkarr: the DHT did not answer';
		listAuthorizedGrantsMock.mockResolvedValue(err(reason));
		const dispatch = jest.fn();

		const result = await refreshAuthorizedGrants({ pubky: 'user-pubky', dispatch });

		expect(result.isErr()).toBe(true);
		expect(loadAuthorizedGrantsFailed).toHaveBeenCalledWith({
			pubky: 'user-pubky',
			requestId: expect.any(Number),
			// What the network says is for the log.
			error: 'grants.paykitUnavailable',
			enrolled: [],
		});
		expect(warn).toHaveBeenCalledWith(expect.any(String), reason);
		expect(dispatch).toHaveBeenCalledTimes(2);
		warn.mockRestore();
	});

	it.each([
		'homeservers.signInRequired',
		'homeservers.accountChanged',
		'pubkyErrors.homeserverNotFound',
		'auth.dispatchPending.clock',
	])('keeps a text that says what the user can do: %s', async text => {
		listAuthorizedGrantsMock.mockResolvedValue(err(text));

		await refreshAuthorizedGrants({ pubky: 'user-pubky', dispatch: jest.fn() });

		expect(loadAuthorizedGrantsFailed).toHaveBeenCalledWith(expect.objectContaining({ error: text }));
	});

	it('names the apps approved on this device also when the Homeserver cannot list any', async () => {
		listAuthorizedGrantsMock.mockResolvedValue(err('Offline'));
		jest.mocked(enrolledDispatchApps).mockResolvedValue({ apps: ['shop.example'], isComplete: true });

		await refreshAuthorizedGrants({ pubky: 'user-pubky', dispatch: jest.fn() });

		expect(loadAuthorizedGrantsFailed).toHaveBeenCalledWith(
			expect.objectContaining({ error: 'grants.paykitUnavailable', enrolled: ['shop.example'] }),
		);
	});

	it('coalesces simultaneous refreshes for the same pubky', async () => {
		listAuthorizedGrantsMock.mockResolvedValue(ok({ grants: [grant], sessionId: 'ring-session' }));
		const dispatch = jest.fn();

		const results = await Promise.all([
			refreshAuthorizedGrants({ pubky: 'user-pubky', dispatch }),
			refreshAuthorizedGrants({ pubky: 'user-pubky', dispatch }),
		]);

		expect(results.every(result => result.isOk())).toBe(true);
		expect(listAuthorizedGrantsMock).toHaveBeenCalledTimes(1);
	});

	it('reloads after an in-flight request when grants have changed', async () => {
		let resolveInitialRequest: (
			result: ReturnType<typeof ok<{ grants: (typeof grant)[]; sessionId: string }>>,
		) => void;
		listAuthorizedGrantsMock
			.mockImplementationOnce(
				() =>
					new Promise(resolve => {
						resolveInitialRequest = resolve;
					}),
			)
			.mockResolvedValueOnce(ok({ grants: [grant], sessionId: 'ring-session' }));
		const dispatch = jest.fn();

		const initialRefresh = refreshAuthorizedGrants({ pubky: 'user-pubky', dispatch });
		const postAuthorizationRefresh = refreshAuthorizedGrants({
			pubky: 'user-pubky',
			dispatch,
			forceReload: true,
		});

		expect(listAuthorizedGrantsMock).toHaveBeenCalledTimes(1);
		resolveInitialRequest!(ok({ grants: [], sessionId: 'ring-session' }));
		await initialRefresh;
		const result = await postAuthorizationRefresh;

		expect(result.isOk()).toBe(true);
		expect(listAuthorizedGrantsMock).toHaveBeenCalledTimes(2);
		if (result.isOk()) {
			expect(result.value.grants).toEqual([grant]);
		}
	});

	it('updates the count immediately and retries until an authorized grant is listed', async () => {
		listAuthorizedGrantsMock
			.mockResolvedValueOnce(ok({ grants: [], sessionId: 'ring-session' }))
			.mockResolvedValueOnce(ok({ grants: [grant], sessionId: 'ring-session' }));
		const dispatch = jest.fn();

		const resultPromise = refreshAuthorizedGrantsAfterAuthorization({
			pubky: 'user-pubky',
			dispatch,
			currentCount: 0,
		});

		expect(incrementAuthorizedGrantCount).toHaveBeenCalledWith({ pubky: 'user-pubky' });
		const result = await resultPromise;

		expect(result.isOk()).toBe(true);
		expect(listAuthorizedGrantsMock).toHaveBeenCalledTimes(2);
		expect(loadAuthorizedGrantsSucceeded).toHaveBeenCalledTimes(1);
	});

	it('does not refresh or increment grants for an adopted pubky after authorization', async () => {
		canManagePubkyGrantsFromStoreMock.mockReturnValue(false);
		const dispatch = jest.fn();

		await syncAuthorizedGrantsAfterAuth({
			pubky: 'adopted-pubky',
			dispatch,
			currentCount: 3,
			isGrantAuth: true,
		});

		expect(incrementAuthorizedGrantCount).not.toHaveBeenCalled();
		expect(listAuthorizedGrantsMock).not.toHaveBeenCalled();
		expect(dispatch).not.toHaveBeenCalled();
	});
});

describe('what an app gave itself after the user revoked it', () => {
	const access = (grant_id: string, data: object = {}): typeof grant => ({ ...grant, grant_id, ...data });
	const [first, second] = [access('first'), access('second', { capabilities: '/pub/:rw' })];
	const others = [
		access('longer', { client_id: 'example.app.org' }),
		access('suite', { client_id: 'suite', kind: 'parent' }),
		access('child', { kind: 'child', parent_id: 'suite' }),
	];
	const revoke = jest.mocked(revokeAuthorizedGrant);
	const settle = (...grantIds: string[]): void => {
		jest.mocked(settledRevocations).mockReturnValue([{ clientId: 'example.app', grantIds }]);
	};
	const load = async (grants: (typeof grant)[], forceReload = true): Promise<string[]> => {
		listAuthorizedGrantsMock.mockResolvedValue(ok({ grants, sessionId: 'ring-session' }));
		await refreshAuthorizedGrants({ pubky: 'user-pubky', dispatch: jest.fn(), forceReload });
		const [{ grants: shown }] = jest.mocked(loadAuthorizedGrantsSucceeded).mock.lastCall!;
		return shown.map(({ grant_id }) => grant_id).sort();
	};
	beforeEach(() => {
		jest.clearAllMocks();
		jest.mocked(enrolledDispatchApps).mockResolvedValue({ apps: [], isComplete: true });
		settle('first', 'second');
		revoke.mockImplementation(async ({ isCurrent }) => (isCurrent() ? ok('revoked') : err('changed')));
	});
	afterEach(() => {
		jest.mocked(settledRevocations).mockReturnValue([]);
	});

	it('goes once the Dispatch took the revocation, and nothing else does', async () => {
		expect(await load([first, second, ...others])).toEqual(['child', 'longer', 'suite']);
		expect(revoke.mock.calls.map(([{ pubky, sessionId, grantId }]) => [pubky, sessionId, grantId])).toEqual([
			['user-pubky', 'ring-session', 'first'],
			['user-pubky', 'ring-session', 'second'],
		]);
		expect(jest.mocked(forgetRevokedApp).mock.calls).toEqual([['user-pubky', 'example.app']]);
	});

	it('leaves what the user gave the app since, also when its clock is behind', async () => {
		settle('first');
		const given = access('given', { issued_at: 0 });
		expect(await load([given, first])).toEqual(['given']);
		expect(await load([given])).toEqual(['given']);
		expect(revoke).toHaveBeenCalledTimes(1);
		expect(forgetRevokedApp).toHaveBeenCalled();
	});

	it('goes also when the list is from before that and does not have it', async () => {
		let settled: ReturnType<typeof settledRevocations> = [];
		jest.mocked(settledRevocations).mockImplementation(() => settled);
		jest.mocked(enrolledDispatchApps).mockImplementation(async () => {
			// A run went through while the list loaded.
			settled = [{ clientId: 'example.app', grantIds: ['first'] }];
			return { apps: [], isComplete: true };
		});
		revoke.mockResolvedValueOnce(err('offline'));
		await load(others);
		expect(revoke).toHaveBeenCalledWith(expect.objectContaining({ grantId: 'first' }));
		expect(forgetRevokedApp).not.toHaveBeenCalled();
		await load(others, false);
		expect(revoke).toHaveBeenCalledTimes(2);
		expect(forgetRevokedApp).toHaveBeenCalledTimes(1);
	});

	it.each<[string, () => void]>([
		['while its access goes', () => revoke.mockImplementationOnce(async () => {
			settle('first', 'later');
			return ok('revoked');
		})],
		['while the list loads', () => jest.mocked(enrolledDispatchApps).mockImplementationOnce(async () => {
			settle('later');
			return { apps: [], isComplete: true };
		})],
	])('goes also when the user approved the app and revoked it again %s', async (_, change) => {
		settle('first');
		change();
		revoke.mockResolvedValue(err('offline'));
		// The list is from before that.
		await load([first]);
		expect(forgetRevokedApp).not.toHaveBeenCalled();
		revoke.mockResolvedValue(ok('revoked'));
		expect(await load([access('later')])).toEqual([]);
		expect(revoke).toHaveBeenLastCalledWith(expect.objectContaining({ grantId: 'later' }));
		expect(forgetRevokedApp).toHaveBeenCalledTimes(1);
	});

	it('is forgotten when a list from after that does not have it', async () => {
		expect(await load(others)).toEqual(['child', 'longer', 'suite']);
		expect(revoke).not.toHaveBeenCalled();
		expect(jest.mocked(forgetRevokedApp).mock.calls).toEqual([['user-pubky', 'example.app']]);
	});

	it('stays while the Dispatch has yet to take it', async () => {
		jest.mocked(settledRevocations).mockReturnValue([]);
		expect(await load([first, ...others])).toEqual(['child', 'first', 'longer', 'suite']);
		expect(revoke).not.toHaveBeenCalled();
		expect(forgetRevokedApp).not.toHaveBeenCalled();
	});

	it.each([
		['is refused', () => Promise.resolve(err<string>('offline'))],
		['fails', () => Promise.reject(new Error('offline'))],
	])('is still listed, and goes at the next try, when that %s', async (_, fail) => {
		revoke.mockImplementationOnce(fail);
		expect(await load([first, second])).toEqual(['first']);
		expect(forgetRevokedApp).not.toHaveBeenCalled();
		expect(await load([first])).toEqual([]);
		expect(forgetRevokedApp).toHaveBeenCalledTimes(1);
	});

	it('stays from the moment on that the user approves the app anew', async () => {
		revoke.mockImplementationOnce(async () => {
			jest.mocked(settledRevocations).mockReturnValue([]);
			return ok('revoked');
		});
		expect(await load([first, second])).toEqual(['second']);
	});

	it.each<[string, AuthorizedGrantsStatus, boolean, number]>([
		['looks for it also in a list that nobody opened', 'idle', true, 1],
		['leaves it to a list that loads', 'loading', true, 0],
		['leaves it while the grants cannot be managed', 'idle', false, 0],
	])('%s', async (_, status, canManage, loads) => {
		canManagePubkyGrantsFromStoreMock.mockReturnValue(canManage);
		settle('first');
		listAuthorizedGrantsMock.mockResolvedValue(ok({ grants: [first], sessionId: 'ring-session' }));
		jest.mocked(getAuthorizedGrantsEntryFromStore).mockReturnValue({ grants: [], count: 0, status, hasLoaded: false });
		await showChangedApps('user-pubky', jest.fn());
		expect(listAuthorizedGrantsMock).toHaveBeenCalledTimes(loads);
		expect(revoke).toHaveBeenCalledTimes(loads);
		canManagePubkyGrantsFromStoreMock.mockReturnValue(true);
	});
});

describe('showChangedApps', () => {
	const dispatch = jest.fn();
	const listed = [grant, paykitOnlyGrant('bitkit.to'), paykitOnlyGrant('shop.example')];
	const show = (
		apps: string[],
		status: AuthorizedGrantsStatus = 'success',
		isComplete = true,
		error?: string,
	): Promise<void> => {
		jest.mocked(enrolledDispatchApps).mockResolvedValue({ apps, isComplete });
		jest.mocked(getAuthorizedGrantsEntryFromStore).mockImplementation(() => ({
			...{ grants: listed, count: listed.length, status, error, hasLoaded: true },
		}));
		return showChangedApps('user-pubky', dispatch);
	};
	beforeEach(() => {
		jest.clearAllMocks();
		listAuthorizedGrantsMock.mockResolvedValue(ok({ grants: [grant], sessionId: 'ring-session' }));
	});

	it('takes an app that left off the list without loading it', async () => {
		await show(['shop.example', 'example.app']);
		expect(dispatch.mock.calls).toEqual([
			[removeAuthorizedGrant({ pubky: 'user-pubky', grantId: paykitOnlyGrant('bitkit.to').grant_id })],
		]);
		expect(listAuthorizedGrantsMock).not.toHaveBeenCalled();
	});

	it('loads the list once when it has a new app', async () => {
		await show(['shop.example', 'new.example']);
		expect(listAuthorizedGrantsMock).toHaveBeenCalledTimes(1);
		expect(loadAuthorizedGrantsSucceeded).toHaveBeenCalledWith(
			expect.objectContaining({ grants: [grant, paykitOnlyGrant('new.example'), paykitOnlyGrant('shop.example')] }),
		);
	});

	it('loads a list again that did not load: it shows the apps read then', async () => {
		await show(['shop.example'], 'error');
		expect(listAuthorizedGrantsMock).toHaveBeenCalledTimes(1);
	});

	it('loads a list again that says apps may be missing, once all can be read', async () => {
		const apps = ['shop.example', 'bitkit.to'];
		await show(apps, 'success', false, 'grants.paykitUnavailable');
		expect(listAuthorizedGrantsMock).not.toHaveBeenCalled();
		await show(apps, 'success', true, 'grants.paykitUnavailable');
		expect(listAuthorizedGrantsMock).toHaveBeenCalledTimes(1);
	});

	it.each<[string, string[], AuthorizedGrantsStatus, boolean]>([
		['nothing changed', ['shop.example', 'bitkit.to'], 'success', true],
		// That reads the apps itself.
		['the list loads', ['new.example'], 'loading', true],
		['the apps cannot all be read', [], 'success', false],
	])('leaves the list alone when %s', async (_, apps, status, isComplete) => {
		await show(apps, status, isComplete);
		expect(dispatch).not.toHaveBeenCalled();
	});

	it('leaves it alone while the user is about to revoke an app', async () => {
		const closed = Promise.withResolvers<void>();
		jest.mocked(waitForSheetToClose).mockReturnValueOnce(closed.promise);
		const shown = show([]);
		await new Promise(resolve => setImmediate(resolve));
		expect(waitForSheetToClose).toHaveBeenCalledWith('revoke-grant');
		expect(dispatch).not.toHaveBeenCalled();
		closed.resolve();
		await shown;
		expect(dispatch).toHaveBeenCalledTimes(2);
	});
});
