import { err, ok } from '@synonymdev/result';
import {
	refreshAuthorizedGrants,
	refreshAuthorizedGrantsAfterAuthorization,
	showChangedApps,
	syncAuthorizedGrantsAfterAuth,
} from '../src/utils/authorizedGrants.ts';
import { enrolledDispatchApps } from '../src/utils/dispatch.ts';
import { paykitOnlyGrant } from '../src/utils/grantOrder.ts';
import { listAuthorizedGrants } from '../src/utils/pubky.ts';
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
}));

jest.mock('../src/utils/dispatch.ts', () => ({ enrolledDispatchApps: jest.fn() }));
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
		listAuthorizedGrantsMock.mockResolvedValue(err('Offline'));
		const dispatch = jest.fn();

		const result = await refreshAuthorizedGrants({ pubky: 'user-pubky', dispatch });

		expect(result.isErr()).toBe(true);
		expect(loadAuthorizedGrantsFailed).toHaveBeenCalledWith({
			pubky: 'user-pubky',
			requestId: expect.any(Number),
			error: 'Offline',
			enrolled: [],
		});
		expect(dispatch).toHaveBeenCalledTimes(2);
	});

	it('names the apps approved on this device also when the Homeserver cannot list any', async () => {
		listAuthorizedGrantsMock.mockResolvedValue(err('Offline'));
		jest.mocked(enrolledDispatchApps).mockResolvedValue({ apps: ['shop.example'], isComplete: true });

		await refreshAuthorizedGrants({ pubky: 'user-pubky', dispatch: jest.fn() });

		expect(loadAuthorizedGrantsFailed).toHaveBeenCalledWith(
			expect.objectContaining({ error: 'Offline', enrolled: ['shop.example'] }),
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
