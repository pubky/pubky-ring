import React from 'react';
import { AppState } from 'react-native';
import Keychain from 'react-native-keychain';
import * as NativePubky from '@synonymdev/react-native-pubky';
import { ok } from '@synonymdev/result';
import { act, render } from '@testing-library/react-native';
import { Provider } from 'react-redux';
import App from '../App';
import { store } from '../src/store';
import { addPubky, addSession, removePubky, resetPubkys } from '../src/store/slices/pubkysSlice';
import { sanitizePubkySessions } from '../src/store/transforms/pubkyPersistence';
import { deletePubky, signInToHomeserver } from '../src/utils/pubky';

jest.mock('immer', () => jest.requireActual('../node_modules/immer/dist/cjs/index.js'));
jest.mock('react-redux', () => jest.requireActual('../node_modules/react-redux/dist/cjs/index.js'));
jest.mock('@synonymdev/react-native-pubky', () => ({ signIn: jest.fn(), signOut: jest.fn() }));
jest.mock('@synonymdev/react-native-toast', () => ({ configureToast: jest.fn(), showToast: jest.fn() }));
jest.mock('uuid', () => ({ v5: (secret: string) => `id-of-${secret}` }));
jest.mock('react-native-keychain', () => ({
	__esModule: true,
	default: {
		ACCESSIBLE: {},
		getGenericPassword: jest.fn(),
		setGenericPassword: jest.fn(),
		resetGenericPassword: jest.fn(),
		getAllGenericPasswordServices: jest.fn(),
	},
}));
jest.mock('../src/store', () => {
	const { configureStore } = require('@reduxjs/toolkit');
	return {
		store: configureStore({
			reducer: {
				pubky: require('../src/store/slices/pubkysSlice').default,
				settings: require('../src/store/slices/settingsSlice').default,
			},
		}),
	};
});
jest.mock('@react-native-community/netinfo', () => ({
	__esModule: true,
	default: { addEventListener: jest.fn(() => jest.fn()) },
}));
jest.mock('react-native-safe-area-context', () => {
	const { View } = require('react-native');
	return { SafeAreaProvider: View, SafeAreaView: View, useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) };
});
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('../src/i18n', () => ({ __esModule: true, default: { t: (key: string) => key } }));
jest.mock('../src/navigation/RootNavigator.tsx', () => ({ __esModule: true, default: () => null }));
jest.mock('../src/passkey/usePasskeySnapshotSync.ts', () => ({ usePasskeySnapshotSync: jest.fn() }));
jest.mock('../src/utils/inputParser.ts', () => ({ parseInput: jest.fn() }));
jest.mock('../src/utils/helpers.ts', () => ({ checkNetworkConnection: jest.fn(async () => true) }));
jest.mock('../src/utils/manageInRing.ts', () => ({
	finishManageInRing: jest.fn(),
	resumeAllDispatch: jest.fn(),
}));
jest.mock('../src/utils/dispatch.ts', () => ({ restoreDispatch: jest.fn(async () => undefined) }));
jest.mock('../src/utils/sharedPubky.ts', () => ({
	publishOwnedPubky: jest.fn(async () => undefined),
	unpublishOwnedPubky: jest.fn(async () => require('@synonymdev/result').ok(undefined)),
}));

const PUBKY = `pk:${'y'.repeat(52)}`;
const secretOf = (pubky: string, sessionId: string): string => `pubky-session:${pubky}:${sessionId}`;
const keychain = jest.mocked(Keychain);
/** What the keychain holds, by service. */
const kept = new Map<string, string>();
const keptSessions = (): string[] => [...kept.keys()].filter(key => key.startsWith('pubky-session:'));
let locked = false;

const add = (sessionId: string): void => {
	store.dispatch(addPubky({ pubky: PUBKY }));
	store.dispatch(
		addSession({
			pubky: PUBKY,
			session: { id: sessionId, grant_id: sessionId, capabilities: ['/:rw'], created_at: 1 },
		}),
	);
	kept.set(secretOf(PUBKY, sessionId), 'grant');
};
const settle = (): Promise<void> => act(async () => new Promise<void>(resolve => setImmediate(resolve)));
const start = async (): Promise<void> => {
	const { unmount } = render(
		<Provider store={store}>
			<App />
		</Provider>,
	);
	await settle();
	await settle();
	unmount();
};

beforeEach(() => {
	jest.clearAllMocks();
	kept.clear();
	locked = false;
	store.dispatch(resetPubkys());
	keychain.getGenericPassword.mockImplementation(async options => {
		const password = kept.get(options?.service ?? '');
		return password ? { service: '', username: '', password, storage: 'keychain' as never } : false;
	});
	keychain.setGenericPassword.mockImplementation(async (_, password, options) => {
		kept.set(options?.service ?? '', password);
		return { service: '', storage: 'keychain' as never };
	});
	keychain.resetGenericPassword.mockImplementation(async options => {
		if (locked) throw new Error('User interaction is not allowed.');
		kept.delete(options?.service ?? '');
		return true;
	});
	keychain.getAllGenericPasswordServices.mockImplementation(async () => [...kept.keys()]);
});

it('keeps the sessions of a listed pubky at the start', async () => {
	add('one');
	await start();
	expect(keptSessions()).toEqual([secretOf(PUBKY, 'one')]);
});

it('keeps the sessions of a pubky that another Ring build on the phone lists', async () => {
	kept.set(secretOf('another', 'one'), 'grant');
	await start();
	expect(keptSessions()).toEqual([secretOf('another', 'one')]);
});

it('finishes at the next start what a deletion could not clear', async () => {
	add('one');
	add('two');
	locked = true;
	await deletePubky(PUBKY, store.dispatch);
	await start();
	expect(keptSessions()).toHaveLength(2);
	// What is saved of the store holds both, so they outlast the process.
	expect(sanitizePubkySessions(store.getState().pubky).sessionsToClear).toHaveLength(2);

	locked = false;
	await start();
	expect(keptSessions()).toEqual([]);
	expect(store.getState().pubky.sessionsToClear).toEqual([]);
});

it('notes a session once that the keychain names twice', async () => {
	kept.set(secretOf(PUBKY, 'unlisted'), 'grant');
	keychain.getAllGenericPasswordServices.mockImplementation(async () => [...kept.keys(), ...kept.keys()]);
	store.dispatch(addPubky({ pubky: PUBKY }));
	locked = true;
	await deletePubky(PUBKY, store.dispatch);
	await settle();
	expect(store.getState().pubky.sessionsToClear).toEqual([{ pubky: PUBKY, sessionId: 'unlisted' }]);
});

it('finishes it for a session that the pubky did not list, too', async () => {
	add('one');
	kept.set(secretOf(PUBKY, 'unlisted'), 'grant');
	kept.set(secretOf('another', 'one'), 'grant');
	locked = true;
	await deletePubky(PUBKY, store.dispatch);
	await start();
	expect(keptSessions()).toHaveLength(3);

	locked = false;
	await start();
	expect(keptSessions()).toEqual([secretOf('another', 'one')]);
	expect(store.getState().pubky.sessionsToClear).toEqual([]);
});

describe('when the keychain could not tell at the deletion which sessions it holds', () => {
	beforeEach(async () => {
		kept.set(secretOf(PUBKY, 'unlisted'), 'grant');
		kept.set(secretOf('another', 'one'), 'grant');
		store.dispatch(addPubky({ pubky: PUBKY }));
		const list = keychain.getAllGenericPasswordServices.getMockImplementation()!;
		keychain.getAllGenericPasswordServices.mockRejectedValue(new Error('locked'));
		await deletePubky(PUBKY, store.dispatch);
		await start();
		expect(keptSessions()).toHaveLength(2);
		keychain.getAllGenericPasswordServices.mockImplementation(list);
	});

	it('looks them up at the next start', async () => {
		await start();
		expect(keptSessions()).toEqual([secretOf('another', 'one')]);
		expect(store.getState().pubky.sessionsToClear).toEqual([]);
	});

	it('leaves a pubky that was added again alone until it is deleted again', async () => {
		add('new');
		await start();
		expect(keptSessions()).toContain(secretOf(PUBKY, 'new'));
		await deletePubky(PUBKY, store.dispatch);
		await settle();
		expect(keptSessions()).toEqual([secretOf('another', 'one')]);
		expect(store.getState().pubky.sessionsToClear).toEqual([]);
	});

	it.each([1, 2])('looks again after a later deletion, with %i older look-ups still open', async open => {
		const answer = Promise.withResolvers<string[]>();
		const older = [...kept.keys()];
		for (let count = 0; count < open; count++) {
			keychain.getAllGenericPasswordServices.mockReturnValueOnce(answer.promise);
			await start();
		}
		store.dispatch(addPubky({ pubky: PUBKY }));
		kept.set(secretOf(PUBKY, 'newer'), 'grant');
		const list = keychain.getAllGenericPasswordServices.getMockImplementation()!;
		keychain.getAllGenericPasswordServices.mockRejectedValue(new Error('locked'));
		await deletePubky(PUBKY, store.dispatch);
		answer.resolve(older);
		await settle();
		expect(keptSessions()).toEqual([secretOf('another', 'one'), secretOf(PUBKY, 'newer')]);

		keychain.getAllGenericPasswordServices.mockImplementation(list);
		await start();
		expect(keptSessions()).toEqual([secretOf('another', 'one')]);
		expect(store.getState().pubky.sessionsToClear).toEqual([]);
	});

	it('leaves nothing noted when the look-up of a later deletion ends first', async () => {
		const list = keychain.getAllGenericPasswordServices.getMockImplementation()!;
		keychain.getAllGenericPasswordServices.mockRejectedValue(new Error('locked'));
		store.dispatch(addPubky({ pubky: PUBKY }));
		await deletePubky(PUBKY, store.dispatch);
		await settle();
		expect(store.getState().pubky.sessionsToClear).toEqual([{ pubky: PUBKY }, { pubky: PUBKY }]);

		const older = Promise.withResolvers<string[]>();
		keychain.getAllGenericPasswordServices.mockImplementation(list).mockReturnValueOnce(older.promise);
		await start();
		older.resolve([...kept.keys()]);
		await settle();
		expect(store.getState().pubky.sessionsToClear).toEqual([]);
		expect(keptSessions()).toEqual([secretOf('another', 'one')]);
	});

	it('leaves the session of a pubky that is added again during the look-up', async () => {
		const answer = Promise.withResolvers<string[]>();
		keychain.getAllGenericPasswordServices.mockReturnValueOnce(answer.promise);
		await start();
		add('new');
		answer.resolve([...kept.keys()]);
		await settle();
		expect(keptSessions()).toContain(secretOf(PUBKY, 'new'));
	});
});

it('finishes it on the return to Ring, too', async () => {
	add('one');
	locked = true;
	await deletePubky(PUBKY, store.dispatch);
	render(
		<Provider store={store}>
			<App />
		</Provider>,
	);
	await settle();
	expect(keptSessions()).toHaveLength(1);
	locked = false;
	for (const [event, listener] of jest.mocked(AppState.addEventListener).mock.calls) {
		if (event === 'change') listener('active');
	}
	await settle();
	expect(keptSessions()).toEqual([]);
});

it('leaves the new session of a pubky that was added again', async () => {
	add('old');
	locked = true;
	await deletePubky(PUBKY, store.dispatch);
	await settle();
	locked = false;
	add('new');
	await start();
	expect(keptSessions()).toEqual([secretOf(PUBKY, 'new')]);
});

it('clears later the session of a sign-in that was saved while its pubky was deleted', async () => {
	store.dispatch(addPubky({ pubky: PUBKY }));
	const native = jest.mocked(NativePubky);
	native.signOut.mockResolvedValue(ok('signed out'));
	native.signIn.mockResolvedValue(
		ok({
			homeserver: 'y'.repeat(52),
			pubky: PUBKY,
			client_id: 'ring',
			grant_id: 'grant',
			grant_secret: 'late',
			capabilities: ['/:rw'],
			created_at: 1,
			token_expires_at: 0,
			grant_expires_at: 0,
		}),
	);
	keychain.setGenericPassword.mockImplementationOnce(async (_, password, options) => {
		kept.set(options?.service ?? '', password);
		store.dispatch(removePubky(PUBKY));
		locked = true;
		return { service: '', storage: 'keychain' as never };
	});
	const signedIn = await signInToHomeserver({
		pubky: PUBKY,
		homeserver: 'y'.repeat(52),
		dispatch: store.dispatch,
		secretKey: 'a'.repeat(64),
	});
	expect(signedIn.isErr() && signedIn.error.message).toBe('errors.signInFailed');
	expect(keptSessions()).toEqual([secretOf(PUBKY, 'id-of-late')]);
	locked = false;
	await start();
	expect(keptSessions()).toEqual([]);
});
