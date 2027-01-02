import { configureStore } from '@reduxjs/toolkit';
import { ok } from '@synonymdev/result';
import type { RootState } from '../src/store';
import { getAuthorizedAppCount, getAuthorizedGrantCount } from '../src/store/selectors/authorizedGrantsSelectors';
import authorizedGrants, { removeAuthorizedGrant } from '../src/store/slices/authorizedGrantsSlice';
import { persistAuthorizedGrantCounts } from '../src/store/transforms/authorizedGrantsPersistence';
import type { GrantInfo } from '../src/types/pubky';
import { refreshAuthorizedGrants, showChangedApps, syncAuthorizedGrantsAfterAuth } from '../src/utils/authorizedGrants';
import { enrolledDispatchApps } from '../src/utils/dispatch';
import { paykitOnlyGrant } from '../src/utils/grantOrder';
import { listAuthorizedGrants } from '../src/utils/pubky';
import { getAuthorizedGrantsEntryFromStore } from '../src/utils/store-helpers';

jest.mock('immer', () => jest.requireActual('../node_modules/immer/dist/cjs/index.js'));
jest.mock('../src/i18n', () => ({ __esModule: true, default: { t: (key: string) => key } }));
jest.mock('../src/sheets/sheetNavigation.tsx', () => ({ waitForSheetToClose: jest.fn() }));
jest.mock('../src/store/slices/pubkysSlice.ts', () => {
	const { createAction } = require('@reduxjs/toolkit');
	return { removePubky: createAction('pubky/remove'), resetPubkys: createAction('pubky/reset') };
});
jest.mock('../src/utils/dispatch.ts', () => ({ enrolledDispatchApps: jest.fn(), settledRevocations: () => [] }));
jest.mock('../src/utils/pubky.ts', () => ({ listAuthorizedGrants: jest.fn() }));
jest.mock('../src/utils/store-helpers.ts', () => ({
	canManagePubkyGrantsFromStore: () => true,
	getAuthorizedGrantsEntryFromStore: jest.fn(),
}));

const pubky = 'pk';
const grant = (id: string): GrantInfo => ({
	grant_id: id,
	client_id: id,
	capabilities: '/pub/:rw',
	issued_at: 1,
	expires_at: 0,
});
const list = jest.mocked(listAuthorizedGrants);
const listed = (...ids: string[]): void => {
	list.mockResolvedValue(ok({ grants: ids.map(grant), sessionId: 'session' }));
};

describe('an app that was only approved for Paykit', () => {
	const load = async () => {
		const store = configureStore({ reducer: { authorizedGrants } });
		jest.mocked(enrolledDispatchApps).mockResolvedValue({ apps: ['shop.example'], isComplete: true });
		listed('first');
		await refreshAuthorizedGrants({ pubky, dispatch: store.dispatch });
		list.mockClear();
		return store;
	};
	const stateOf = (store: { getState: () => object }): RootState => store.getState() as RootState;

	it('counts as an app, but not among the grants the homeserver lists', async () => {
		const store = await load();
		expect(getAuthorizedAppCount(stateOf(store), pubky)).toBe(2);
		expect(getAuthorizedGrantCount(stateOf(store), pubky)).toBe(1);

		store.dispatch(removeAuthorizedGrant({ pubky, grantId: paykitOnlyGrant('shop.example').grant_id }));
		expect(getAuthorizedAppCount(stateOf(store), pubky)).toBe(1);
		expect(getAuthorizedGrantCount(stateOf(store), pubky)).toBe(1);
	});

	it.each([
		['', false],
		[' and a restart', true],
	])('does not make the list wait for one grant more after an approval%s', async (_, restarted) => {
		let store = await load();
		if (restarted) {
			store = configureStore({
				reducer: { authorizedGrants },
				preloadedState: {
					authorizedGrants: persistAuthorizedGrantCounts(store.getState().authorizedGrants),
				},
			});
		}
		listed('first', 'second');
		await syncAuthorizedGrantsAfterAuth({
			pubky,
			dispatch: store.dispatch,
			currentCount: getAuthorizedGrantCount(stateOf(store), pubky),
			isGrantAuth: true,
		});
		expect(list).toHaveBeenCalledTimes(1);
		expect(getAuthorizedAppCount(stateOf(store), pubky)).toBe(3);
	});
});

describe('a list that is loaded while a run changes it shows the apps read last', () => {
	type Read = Awaited<ReturnType<typeof enrolledDispatchApps>>;
	const settle = (): Promise<unknown> => new Promise(resolve => setImmediate(resolve));
	const complete = (...apps: string[]): Read => ({ apps, isComplete: true });
	const missing: Read = { apps: [], isComplete: false };

	it.each<[string, 'load' | 'run', Read, Read, Read]>([
		['once Ring can read them all', 'load', complete('shop.example'), missing, complete('shop.example')],
		['when one left', 'load', complete('shop.example'), complete('shop.example'), complete()],
		['when one came', 'run', complete(), complete(), complete('shop.example')],
	])('%s', async (_, first, before, older, newer) => {
		const store = configureStore({ reducer: { authorizedGrants } });
		const entry = (): ReturnType<typeof getAuthorizedGrantsEntryFromStore> =>
			store.getState().authorizedGrants.byPubky[pubky];
		jest.mocked(getAuthorizedGrantsEntryFromStore).mockImplementation(entry);
		const updates = {
			load: () => refreshAuthorizedGrants({ pubky, dispatch: store.dispatch, forceReload: true }),
			run: () => showChangedApps(pubky, store.dispatch),
		};
		listed('first');
		jest.mocked(enrolledDispatchApps).mockResolvedValue(before);
		await updates.load();

		const read = Promise.withResolvers<Read>();
		jest.mocked(enrolledDispatchApps).mockReturnValueOnce(read.promise).mockResolvedValue(newer);
		const started: Promise<unknown>[] = [updates[first]()];
		await settle();
		started.push(updates[first === 'load' ? 'run' : 'load']());
		await settle();
		read.resolve(older);
		await Promise.all(started);
		expect(entry()).toMatchObject({ status: 'success', error: undefined });
		expect(entry().grants.map(({ client_id }) => client_id).sort()).toEqual(['first', ...newer.apps]);
	});
});

it('counts an app that connected twice as one also after a restart', () => {
	const record = `/pub/pubky-dispatch/v1/apps/${'b'.repeat(26)}.json:rw`;
	const grants = ['old', 'new'].map(id => ({ ...grant('shop.example'), grant_id: id, capabilities: record }));
	const entry = { grants, count: 2, status: 'success' as const, hasLoaded: true };
	const restart = (state: ReturnType<typeof persistAuthorizedGrantCounts>) =>
		persistAuthorizedGrantCounts(structuredClone(state));
	// Saved again when Ring closes without having loaded the list.
	const saved = restart(restart({ byPubky: { [pubky]: entry } }));
	expect(getAuthorizedAppCount({ authorizedGrants: saved } as unknown as RootState, pubky)).toBe(1);
});
