import { Platform } from 'react-native';
import Keychain from 'react-native-keychain';
import * as NativePubky from '@synonymdev/react-native-pubky';
import { ok } from '@synonymdev/result';
import { store } from '../src/store';
import { addPubky, resetPubkys, setPubkyData } from '../src/store/slices/pubkysSlice';
import { restoreDispatch } from '../src/utils/dispatch';
import { deletePubky, getPubkySecretKey, importPubky } from '../src/utils/pubky';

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
		getAllGenericPasswordServices: jest.fn(async () => []),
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
jest.mock('../src/utils/sharedPubky.ts', () => ({
	publishOwnedPubky: jest.fn(async () => undefined),
	unpublishOwnedPubky: jest.fn(async () => ({ isErr: () => false })),
}));

const PUBKY = 'y'.repeat(52);
const SECRET = 'a'.repeat(64);
const PHRASE = 'abandon ability able';
const secretEntry = `pubky-secret:${PUBKY}`;
const phraseEntry = `pubky-mnemonic:${PUBKY}`;
/** The one entry an older Ring kept both in. */
const olderEntry = PUBKY;
const saved: [string, string][] = [
	[secretEntry, SECRET],
	[phraseEntry, PHRASE],
];

/** What the keychain holds, by service. */
const kept = new Map<string, string>();
/** How often writing an entry still fails. On iOS a write deletes what is there first. */
const failingWrites = new Map<string, number>();
/** The code that reading an entry fails with, until it is written again. */
const unreadable = new Map<string, string>();
const BROKEN = { ios: '-26275', android: 'E_CRYPTO_FAILED' };
const LOCKED = { ios: '-25308', android: 'E_KEYSTORE_ACCESS_ERROR' };
const keychain = jest.mocked(Keychain);
const native = jest.mocked(NativePubky);

const importWith = (mnemonic: string) => importPubky({ secretKey: SECRET, mnemonic, dispatch: store.dispatch });
const list = () => store.dispatch(addPubky({ pubky: PUBKY }));

beforeEach(() => {
	jest.clearAllMocks();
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
		if (unreadable.has(service)) throw Object.assign(new Error('read failed'), { code: unreadable.get(service) });
		const password = kept.get(service);
		return password ? { service, username: service, password, storage: 'keychain' as never } : false;
	});
	keychain.setGenericPassword.mockImplementation(async (service, password) => {
		if (Platform.OS === 'ios') kept.delete(service);
		const failures = failingWrites.get(service) ?? 0;
		if (failures > 0) {
			failingWrites.set(service, failures - 1);
			throw new Error('write failed');
		}
		kept.set(service, password);
		unreadable.delete(service);
		return { service, storage: 'keychain' as never };
	});
	keychain.resetGenericPassword.mockImplementation(async options => {
		kept.delete(options?.service ?? '');
		unreadable.delete(options?.service ?? '');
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

it.each([PHRASE, ''])('takes back the new key when an older record keeps the pubky, phrase: "%s"', async phrase => {
	const older = [olderEntry, JSON.stringify({ secretKey: SECRET, mnemonic: PHRASE })] as const;
	kept.set(...older);
	failingWrites.set(phraseEntry, 1);
	expect((await importWith(phrase)).isErr()).toBe(true);
	expect([...kept]).toEqual([older]);
	expect((await importWith(phrase)).isOk()).toBe(true);
	expect([...kept]).toEqual(saved);
});

it('takes back the new key also when an older record cannot be read any more', async () => {
	const older = [olderEntry, JSON.stringify({ secretKey: SECRET, mnemonic: PHRASE })] as const;
	kept.set(...older);
	keychain.setGenericPassword.mockImplementation(async (service, password) => {
		if (service === phraseEntry) {
			unreadable.set(olderEntry, LOCKED.ios);
			throw new Error('write failed');
		}
		kept.set(service, password);
		return { service, storage: 'keychain' as never };
	});
	expect((await importWith(PHRASE)).isErr()).toBe(true);
	expect([...kept]).toEqual([older]);
});

it('leaves nothing of a new pubky when it cannot tell whether an older record is gone', async () => {
	const reset = keychain.resetGenericPassword.getMockImplementation()!;
	keychain.resetGenericPassword.mockImplementation(async options => {
		if (options?.service !== olderEntry) return reset(options);
		unreadable.set(olderEntry, LOCKED.ios);
		throw new Error('locked');
	});
	expect((await importWith(PHRASE)).isErr()).toBe(true);
	expect([...kept]).toEqual([]);
});

it('leaves both as they were when an older record can be neither removed nor replaced', async () => {
	const older = [olderEntry, JSON.stringify({ secretKey: SECRET, mnemonic: PHRASE })] as const;
	kept.set(...older);
	const [write, reset] = [keychain.setGenericPassword, keychain.resetGenericPassword].map(
		mock => mock.getMockImplementation() as (...args: unknown[]) => Promise<never>,
	);
	keychain.setGenericPassword.mockImplementation(async (service, password) => {
		if (service === olderEntry) throw new Error('no space left');
		return write(service, password);
	});
	keychain.resetGenericPassword.mockImplementation(async options => {
		if (options?.service === olderEntry) throw new Error('no space left');
		return reset(options);
	});
	expect((await importWith(PHRASE)).isErr()).toBe(true);
	expect([...kept]).toEqual([older]);
	expect(store.getState().pubky.pubkys).toEqual({});
});

it.each([
	['damaged by then', BROKEN.android, ''],
	['unreadable all along', BROKEN.ios, PHRASE],
])('has imported the pubky once both entries are saved, also if an older record that stays is %s', async (when, code, phrase) => {
	kept.set(olderEntry, JSON.stringify({ secretKey: SECRET, mnemonic: PHRASE }));
	if (when === 'unreadable all along') unreadable.set(olderEntry, code);
	const reset = keychain.resetGenericPassword.getMockImplementation()!;
	keychain.resetGenericPassword.mockImplementation(async options => {
		if (options?.service !== olderEntry) return reset(options);
		// Android removes the encryption key first.
		unreadable.set(olderEntry, code);
		throw new Error('no space left');
	});
	expect((await importWith(phrase)).isOk()).toBe(true);
	expect([secretEntry, phraseEntry].map(entry => kept.get(entry))).toEqual([SECRET, PHRASE]);
	expect(Object.keys(store.getState().pubky.pubkys)).toEqual([PUBKY]);
});

describe.each(['ios', 'android'] as const)('on %s', os => {
	beforeEach(() => {
		jest.replaceProperty(Platform, 'OS', os);
		saved.forEach(([service, value]) => kept.set(service, value));
	});
	const nothingDone = () => {
		expect([...kept]).toEqual(saved);
		expect(keychain.setGenericPassword).not.toHaveBeenCalled();
		expect(keychain.resetGenericPassword).not.toHaveBeenCalled();
	};

	describe.each([
		['listed', true],
		['not listed', false],
	])('of a pubky that is %s', (_, listed) => {
		// On iOS a failed write loses the entry, and only an unlisted pubky can't be deleted first.
		const repairs = os === 'android' || !listed;
		beforeEach(() => {
			if (listed) list();
		});

		it.each([
			['the key', secretEntry],
			['the phrase', phraseEntry],
		])('keeps or brings back %s that cannot be read when writing it fails', async (__, entry) => {
			unreadable.set(entry, BROKEN[os]);
			failingWrites.set(entry, 1);
			expect((await importWith(PHRASE)).isErr()).toBe(true);
			expect(kept.has(entry)).toBe(os === 'android' || listed);
			// The next import saves both, unless it has to leave the entry.
			expect((await importWith(PHRASE)).isOk()).toBe(repairs);
			expect(kept).toEqual(new Map(saved));
		});

		it.each([
			['the key', secretEntry],
			['the phrase', phraseEntry],
		])(`${repairs ? 'writes again' : 'leaves'} %s that cannot be read`, async (__, entry) => {
			unreadable.set(entry, BROKEN[os]);
			const imported = await importWith(PHRASE);
			expect(imported.isOk()).toBe(repairs);
			expect([...unreadable.keys()]).toEqual(repairs ? [] : [entry]);
			expect(kept).toEqual(new Map(saved));
			expect(keychain.setGenericPassword).toHaveBeenCalledTimes(repairs ? 1 : 0);
		});

		it('writes and clears nothing without a phrase while an older record cannot be read', async () => {
			unreadable.set(olderEntry, BROKEN[os]);
			expect((await importWith('')).isErr()).toBe(true);
			nothingDone();
		});

		it('imports the key without a phrase while the phrase cannot be read, and leaves that as it is', async () => {
			unreadable.set(phraseEntry, BROKEN[os]);
			kept.delete(secretEntry);
			expect((await importWith('')).isOk()).toBe(true);
			expect(Object.fromEntries(kept)).toEqual(Object.fromEntries(saved));
			expect([...unreadable.keys()]).toEqual([phraseEntry]);

			const exported = (includeMnemonic: boolean) => getPubkySecretKey(PUBKY, { includeMnemonic });
			expect(await exported(false)).toEqual(ok({ secretKey: SECRET, mnemonic: '' }));
			expect((await exported(true)).isErr()).toBe(true);
			unreadable.set(secretEntry, LOCKED[os]);
			expect((await exported(false)).isErr()).toBe(true);
		});

		it('moves the phrase of an older record only where it can replace the one that cannot be read', async () => {
			unreadable.set(phraseEntry, BROKEN[os]);
			kept.set(olderEntry, JSON.stringify({ secretKey: SECRET, mnemonic: PHRASE }));
			expect((await importWith('')).isOk()).toBe(repairs);
			expect(kept.has(olderEntry)).toBe(!repairs);
			expect(kept.get(phraseEntry)).toBe(PHRASE);
			expect(unreadable.has(phraseEntry)).toBe(!repairs);
		});

		it.each([PHRASE, ''])('writes and clears nothing while the keychain is locked, phrase: "%s"', async phrase => {
			[secretEntry, phraseEntry, olderEntry].forEach(entry => unreadable.set(entry, LOCKED[os]));
			expect((await importWith(phrase)).isErr()).toBe(true);
			nothingDone();
		});
	});

	it('imports a pubky again whose entries could not be read, once it was deleted', async () => {
		list();
		[secretEntry, phraseEntry, olderEntry].forEach(entry => unreadable.set(entry, BROKEN[os]));
		expect((await deletePubky(PUBKY, store.dispatch)).isOk()).toBe(true);
		expect((await importWith(PHRASE)).isOk()).toBe(true);
		expect([...kept]).toEqual(saved);
		expect(unreadable.size).toBe(0);
		expect(Object.keys(store.getState().pubky.pubkys)).toEqual([PUBKY]);
	});
});

it.each([
	['that was another app\'s until now', { sourceApp: 'to.bitkit', signedUp: true }, 1],
	// Signing in looks then.
	['that nobody signed in with yet', { sourceApp: 'to.bitkit', signedUp: false }, 0],
	['that is its own already', { signedUp: true }, 0],
])('looks who manages a pubky %s', async (_, data, looks) => {
	list();
	store.dispatch(setPubkyData({ pubky: PUBKY, data }));
	expect((await importWith(PHRASE)).isOk()).toBe(true);
	expect(store.getState().pubky.pubkys[PUBKY].sourceApp).toBeUndefined();
	expect(jest.mocked(restoreDispatch).mock.calls).toEqual(Array(looks).fill([PUBKY, SECRET]));
});
