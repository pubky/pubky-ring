import { configureStore } from '@reduxjs/toolkit';
import { ok } from '@synonymdev/result';
import type { RootState } from '../src/store';
import { getAuthorizedAppCount, getAuthorizedGrantCount } from '../src/store/selectors/authorizedGrantsSelectors';
import authorizedGrants, { removeAuthorizedGrant } from '../src/store/slices/authorizedGrantsSlice';
import { persistAuthorizedGrantCounts } from '../src/store/transforms/authorizedGrantsPersistence';
import type { GrantInfo } from '../src/types/pubky';
import { refreshAuthorizedGrants, syncAuthorizedGrantsAfterAuth } from '../src/utils/authorizedGrants';
import { enrolledDispatchApps } from '../src/utils/dispatch';
import { paykitOnlyGrant } from '../src/utils/grantOrder';
import { listAuthorizedGrants } from '../src/utils/pubky';

jest.mock('immer', () => jest.requireActual('../node_modules/immer/dist/cjs/index.js'));
jest.mock('../src/i18n', () => ({ __esModule: true, default: { t: (key: string) => key } }));
jest.mock('../src/sheets/sheetNavigation.tsx', () => ({ waitForSheetToClose: jest.fn() }));
jest.mock('../src/store/slices/pubkysSlice.ts', () => {
	const { createAction } = require('@reduxjs/toolkit');
	return { removePubky: createAction('pubky/remove'), resetPubkys: createAction('pubky/reset') };
});
jest.mock('../src/utils/dispatch.ts', () => ({ enrolledDispatchApps: jest.fn() }));
jest.mock('../src/utils/pubky.ts', () => ({ listAuthorizedGrants: jest.fn() }));
jest.mock('../src/utils/store-helpers.ts', () => ({ canManagePubkyGrantsFromStore: () => true }));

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
