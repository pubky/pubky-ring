import Keychain from 'react-native-keychain';
import * as NativePubky from '@synonymdev/react-native-pubky';
import { ok } from '@synonymdev/result';
import { store } from '../src/store';
import { addPubky, resetPubkys } from '../src/store/slices/pubkysSlice';
import { importPubky } from '../src/utils/pubky';

jest.mock('immer', () => jest.requireActual('../node_modules/immer/dist/cjs/index.js'));
jest.mock('@synonymdev/react-native-pubky', () => ({
	getHomeserver: jest.fn(),
	getPublicKeyFromSecretKey: jest.fn(),
	mnemonicPhraseToKeypair: jest.fn(),
}));
jest.mock('@synonymdev/react-native-toast', () => ({ showToast: jest.fn() }));
jest.mock('uuid', () => ({ v5: (secret: string) => secret }));
jest.mock('react-native-keychain', () => ({
	__esModule: true,
	default: {
		ACCESSIBLE: {},
		getGenericPassword: jest.fn(),
		setGenericPassword: jest.fn(),
		resetGenericPassword: jest.fn(),
	},
}));
jest.mock('../src/store', () => {
	const { configureStore } = require('@reduxjs/toolkit');
	return { store: configureStore({ reducer: { pubky: require('../src/store/slices/pubkysSlice').default } }) };
});
jest.mock('../src/utils/helpers.ts', () => ({ checkNetworkConnection: jest.fn(async () => true) }));
jest.mock('../src/i18n', () => ({ __esModule: true, default: { t: (key: string) => key } }));
jest.mock('../src/utils/dispatch.ts', () => ({ restoreDispatch: jest.fn(async () => undefined) }));
jest.mock('../src/utils/sharedPubky.ts', () => ({ publishOwnedPubky: jest.fn(async () => undefined) }));

const PUBKY = 'y'.repeat(52);
const SECRET = 'a'.repeat(64);
const PHRASE = 'abandon ability able';
const secretEntry = `pubky-secret:${PUBKY}`;
const phraseEntry = `pubky-mnemonic:${PUBKY}`;
const saved = [
	[secretEntry, SECRET],
	[phraseEntry, PHRASE],
];

/** What the keychain holds, by service. */
const kept = new Map<string, string>();
/** How often writing an entry still fails. As on iOS, a write deletes what is there first. */
const failingWrites = new Map<string, number>();
const unreadable = new Set<string>();
const keychain = jest.mocked(Keychain);
const native = jest.mocked(NativePubky);

const importWith = (mnemonic: string) => importPubky({ secretKey: SECRET, mnemonic, dispatch: store.dispatch });
const list = () => store.dispatch(addPubky({ pubky: PUBKY }));

beforeEach(() => {
	kept.clear();
	failingWrites.clear();
	unreadable.clear();
	store.dispatch(resetPubkys());
	jest.spyOn(console, 'error').mockImplementation(() => undefined);
	const keypair = { secret_key: SECRET, public_key: PUBKY };
	native.getPublicKeyFromSecretKey.mockResolvedValue(ok({ ...keypair, uri: '' }) as never);
	native.mnemonicPhraseToKeypair.mockResolvedValue(ok({ ...keypair, mnemonic: PHRASE, uri: '' }) as never);
	native.getHomeserver.mockResolvedValue(ok(''));
	keychain.getGenericPassword.mockImplementation(async options => {
		const service = options?.service ?? '';
		if (unreadable.has(service)) throw Object.assign(new Error('Unable to decode the data.'), { code: '-26275' });
		const password = kept.get(service);
		return password ? { service, username: service, password, storage: 'keychain' as never } : false;
	});
	keychain.setGenericPassword.mockImplementation(async (service, password) => {
		kept.delete(service);
		const failures = failingWrites.get(service) ?? 0;
		if (failures > 0) {
			failingWrites.set(service, failures - 1);
			throw new Error('write failed');
		}
		kept.set(service, password);
		return { service, storage: 'keychain' as never };
	});
	keychain.resetGenericPassword.mockImplementation(async options => {
		kept.delete(options?.service ?? '');
		return true;
	});
});
afterEach(() => jest.restoreAllMocks());

it('leaves nothing of a new pubky', async () => {
	failingWrites.set(phraseEntry, 1);
	expect((await importWith(PHRASE)).isErr()).toBe(true);
	expect([...kept]).toEqual([]);
	expect(store.getState().pubky.pubkys).toEqual({});
});

it('takes nothing of a second import of the same pubky that goes on beside it', async () => {
	failingWrites.set(phraseEntry, 1);
	const [first, second] = await Promise.all([importWith(PHRASE), importWith(PHRASE)]);
	expect([first.isOk(), second.isOk()]).toEqual([false, true]);
	expect([...kept]).toEqual(saved);
});

it('leaves the key that the keychain already held of a pubky Ring does not list', async () => {
	kept.set(secretEntry, SECRET);
	failingWrites.set(phraseEntry, 1);
	expect((await importWith(PHRASE)).isErr()).toBe(true);
	expect([...kept]).toEqual([[secretEntry, SECRET]]);
});

describe.each([
	['listed', true],
	['not listed', false],
])('of a pubky that is %s', (_, listed) => {
	it.each([
		['the key', secretEntry, PHRASE],
		['the phrase', phraseEntry, PHRASE],
		['the phrase, imported without one', phraseEntry, ''],
	])('writes and clears nothing while %s cannot be read', async (__, entry, mnemonic) => {
		if (listed) list();
		saved.forEach(([service, value]) => kept.set(service, value));
		unreadable.add(entry);
		failingWrites.set(entry, 1);
		expect((await importWith(mnemonic)).isErr()).toBe(true);
		expect([...kept]).toEqual(saved);
	});
});
