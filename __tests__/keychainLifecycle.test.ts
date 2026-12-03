import { NativeModules, Platform } from 'react-native';
import Keychain from 'react-native-keychain';
import { err, ok } from '@synonymdev/result';
import {
	getPubkyMnemonicKeyName,
	getPubkySecretKeyName,
	migratePubkyKeychainEntry,
	resetPubkyKeychainData,
	savePubkySecrets,
	wipeKeychain,
} from '../src/utils/keychain';
import { deletePubky, pruneMissingExternalPubkys, publishAllOwnedPubkys } from '../src/utils/pubky';
import {
	listExternalPubkys,
	publishOwnedPubky,
	unpublishAllOwnedPubkys,
	unpublishOwnedPubky,
} from '../src/utils/sharedPubky';
import { getPubkyDataFromStore } from '../src/utils/store-helpers';
import { defaultPubkyState } from '../src/store/shapes/pubky';
import type { TPubkys } from '../src/types/pubky';

jest.mock('@synonymdev/react-native-pubky');
jest.mock('@synonymdev/react-native-toast', () => ({ showToast: jest.fn() }));
jest.mock('uuid', () => ({ __esModule: true, v5: jest.fn(() => 'session-id') }));

jest.mock('../src/i18n', () => ({
	__esModule: true,
	default: {
		t: (key: string) => key,
	},
}));

jest.mock('../src/utils/appInfo', () => ({
	getAppIdentifierPrefix: jest.fn(() => 'TEAM123456.'),
}));

jest.mock('../src/utils/sharedPubky', () => ({
	__esModule: true,
	listExternalPubkys: jest.fn(),
	publishOwnedPubky: jest.fn(async () => undefined),
	unpublishAllOwnedPubkys: jest.fn(),
	unpublishOwnedPubky: jest.fn(),
}));

jest.mock('../src/utils/store-helpers', () => ({
	__esModule: true,
	getPubkyDataFromStore: jest.fn(() => undefined),
}));

jest.mock('../src/utils/helpers.ts', () => ({
	__esModule: true,
	checkNetworkConnection: jest.fn(async () => true),
}));

jest.mock('../src/store/slices/pubkysSlice', () => ({
	__esModule: true,
	addPubky: jest.fn(payload => ({ type: 'pubky/addPubky', payload })),
	removePubky: jest.fn(payload => ({ type: 'pubky/removePubky', payload })),
	setPubkyData: jest.fn(payload => ({ type: 'pubky/setPubkyData', payload })),
}));

jest.mock('react-native-keychain', () => ({
	__esModule: true,
	default: {
		ACCESSIBLE: {
			WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'AccessibleWhenUnlockedThisDeviceOnly',
		},
		STORAGE_TYPE: {
			AES_GCM_NO_AUTH: 'KeystoreAESGCM_NoAuth',
		},
		SECURITY_LEVEL: {
			SECURE_SOFTWARE: 'SECURE_SOFTWARE',
		},
		getGenericPassword: jest.fn(),
		setGenericPassword: jest.fn(),
		resetGenericPassword: jest.fn(),
		getAllGenericPasswordServices: jest.fn(),
	},
}));

const PUBKY = 'ufibwbmed6jeq9k4p583go95wofakh9fwpp4k734trq79pd9u1uy';
const EXTERNAL_PUBKY = 'pbkdgr9ubmtpkrx9zjsgxhxd6zfkmqg1tgmnh1ysnnhzuxeaikoy';
const SECRET = 'a'.repeat(64);
const SECRET_ROTATED = 'b'.repeat(64);
const MNEMONIC =
	'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const MNEMONIC_ROTATED =
	'zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong';
const LEGACY = JSON.stringify({ secretKey: SECRET, mnemonic: MNEMONIC });
const PRIVATE_GROUP = 'TEAM123456.app.pubkyring';
const PASSKEY_GROUP = 'TEAM123456.app.pubkyring.passkey';

const storeKeyFor = (group: string, service: string): string => `${group}::${service}`;
const SECRET_STORE_KEY = storeKeyFor(PASSKEY_GROUP, getPubkySecretKeyName(PUBKY));
const MNEMONIC_STORE_KEY = storeKeyFor(PRIVATE_GROUP, getPubkyMnemonicKeyName(PUBKY));
const LEGACY_STORE_KEY = storeKeyFor(PRIVATE_GROUP, PUBKY);

const flush = async (ticks = 4): Promise<void> => {
	for (let i = 0; i < ticks; i += 1) {
		await new Promise<void>(resolve => setImmediate(resolve));
	}
};

interface Gate {
	reached: Promise<void>;
	markReached: () => void;
	wait: Promise<void>;
	release: () => void;
}

const createGate = (): Gate => {
	let markReached!: () => void;
	let release!: () => void;
	const reached = new Promise<void>(resolve => {
		markReached = resolve;
	});
	const wait = new Promise<void>(resolve => {
		release = resolve;
	});
	return { reached, markReached, wait, release };
};

const createPausableKeychain = () => {
	const store = new Map<string, string>();
	let opCount = 0;
	const gates = new Map<number, Gate>();

	const gateAt = (opIndex: number): Gate => {
		const gate = createGate();
		gates.set(opIndex, gate);
		return gate;
	};

	const runOp = async <T>(work: () => T): Promise<T> => {
		opCount += 1;
		const gate = gates.get(opCount);
		if (gate) {
			gate.markReached();
			await gate.wait;
		}
		return work();
	};

	(Keychain.getGenericPassword as jest.Mock).mockImplementation(
		async (opts?: { service?: string; accessGroup?: string }) =>
			runOp(() => {
				const k = storeKeyFor(opts?.accessGroup ?? 'default', opts?.service ?? '');
				return store.has(k) ? { password: store.get(k)! } : false;
			}),
	);
	(Keychain.setGenericPassword as jest.Mock).mockImplementation(
		async (_user: string, password: string, opts?: { service?: string; accessGroup?: string }) =>
			runOp(() => {
				const k = storeKeyFor(opts?.accessGroup ?? 'default', opts?.service ?? '');
				store.set(k, password);
				return { service: opts?.service };
			}),
	);
	(Keychain.resetGenericPassword as jest.Mock).mockImplementation(
		async (opts?: { service?: string; accessGroup?: string }) =>
			runOp(() => {
				const k = storeKeyFor(opts?.accessGroup ?? 'default', opts?.service ?? '');
				store.delete(k);
				return true;
			}),
	);
	(Keychain.getAllGenericPasswordServices as jest.Mock).mockImplementation(async () =>
		runOp(() => [...store.keys()].map(k => k.split('::')[1])),
	);

	return { store, gateAt };
};

describe('keychain lifecycle races (H060, H061) and passkey state pruning (H063)', () => {
	const originalOS = Platform.OS;
	const originalVersion = Platform.Version;
	const originalPubkyPasskey = NativeModules.PubkyPasskey;
	const pruneIdentityMock = jest.fn(async () => true);
	const clearPasskeyStateMock = jest.fn(async () => true);

	beforeEach(() => {
		jest.clearAllMocks();
		Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
		Object.defineProperty(Platform, 'Version', { value: '17.4', configurable: true });
		NativeModules.PubkyPasskey = {
			pruneIdentity: pruneIdentityMock,
			clearPasskeyState: clearPasskeyStateMock,
		};
		(unpublishAllOwnedPubkys as jest.Mock).mockResolvedValue(ok(undefined));
		(unpublishOwnedPubky as jest.Mock).mockResolvedValue(ok(undefined));
		(listExternalPubkys as jest.Mock).mockResolvedValue(ok([]));
		(getPubkyDataFromStore as jest.Mock).mockReturnValue(undefined);
	});

	afterAll(() => {
		Object.defineProperty(Platform, 'OS', { value: originalOS, configurable: true });
		Object.defineProperty(Platform, 'Version', { value: originalVersion, configurable: true });
		NativeModules.PubkyPasskey = originalPubkyPasskey;
	});

	it('S0 control: sequential migrate then wipe leaves an empty keychain', async () => {
		const { store } = createPausableKeychain();
		store.set(LEGACY_STORE_KEY, LEGACY);

		const migration = await migratePubkyKeychainEntry(PUBKY);
		const wipe = await wipeKeychain();

		expect(migration.status).toBe('migrated');
		expect(wipe.isOk()).toBe(true);
		expect(store.size).toBe(0);
	});

	it('S1 (H060): wipeKeychain overlapping an in-flight migration never resurrects secrets', async () => {
		const { store, gateAt } = createPausableKeychain();
		store.set(LEGACY_STORE_KEY, LEGACY);

		// op#1 reads legacy PUBKY; op#2 reads pubky-secret:PUBKY (pause here).
		const migrationGate = gateAt(2);
		const migrationPromise = migratePubkyKeychainEntry(PUBKY);
		try {
			await migrationGate.reached;

			// Start wipe while migration is paused mid-flight.
			const wipePromise = wipeKeychain();
			await flush();

			migrationGate.release();
			const [, wipeRes] = await Promise.all([migrationPromise, wipePromise]);

			expect(wipeRes.isOk()).toBe(true);
			expect(store.size).toBe(0);
			expect(store.has(SECRET_STORE_KEY)).toBe(false);
			expect(store.has(MNEMONIC_STORE_KEY)).toBe(false);
			expect(store.has(LEGACY_STORE_KEY)).toBe(false);
		} finally {
			migrationGate.release();
			await migrationPromise.catch(() => undefined);
		}
	});

	it('S1b (H060): migrate and save queued behind an in-flight wipe abort without writing after wipe', async () => {
		const { store } = createPausableKeychain();
		store.set(LEGACY_STORE_KEY, LEGACY);

		const unpublishGate = createGate();
		(unpublishAllOwnedPubkys as jest.Mock).mockImplementationOnce(async () => {
			unpublishGate.markReached();
			await unpublishGate.wait;
			return ok(undefined);
		});

		const wipePromise = wipeKeychain();
		try {
			await unpublishGate.reached;

			const migrationPromise = migratePubkyKeychainEntry(PUBKY);
			const savePromise = savePubkySecrets({ pubky: PUBKY, secretKey: SECRET, mnemonic: MNEMONIC });
			await flush();

			unpublishGate.release();
			const [wipeRes, migrationRes, saveRes] = await Promise.all([
				wipePromise,
				migrationPromise,
				savePromise,
			]);

			expect(wipeRes.isOk()).toBe(true);
			expect(migrationRes.status).toBe('deferred');
			expect(saveRes.isErr()).toBe(true);
			expect(store.size).toBe(0);
		} finally {
			unpublishGate.release();
			await wipePromise.catch(() => undefined);
		}
	});

	it('S1c (H060): wipeKeychain overlapping an in-flight savePubkySecrets leaves an empty store', async () => {
		const { store, gateAt } = createPausableKeychain();

		// op#1 sets secret, op#2 verifies secret, op#3 sets mnemonic (pause here).
		const saveGate = gateAt(3);
		const savePromise = savePubkySecrets({ pubky: PUBKY, secretKey: SECRET, mnemonic: MNEMONIC });
		try {
			await saveGate.reached;

			const wipePromise = wipeKeychain();
			await flush();
			saveGate.release();

			const [, wipeRes] = await Promise.all([savePromise, wipePromise]);
			expect(wipeRes.isOk()).toBe(true);
			expect(store.size).toBe(0);
		} finally {
			saveGate.release();
			await savePromise.catch(() => undefined);
		}
	});

	it('S1d (H060): failed wipe (unpublish error) does not block queued saves or wipe private entries', async () => {
		const { store } = createPausableKeychain();
		const unpublishGate = createGate();
		(unpublishAllOwnedPubkys as jest.Mock).mockImplementationOnce(async () => {
			unpublishGate.markReached();
			await unpublishGate.wait;
			return err('unpublish failed');
		});

		const wipePromise = wipeKeychain();
		try {
			await unpublishGate.reached;

			const savePromise = savePubkySecrets({ pubky: PUBKY, secretKey: SECRET, mnemonic: MNEMONIC });
			await flush();

			unpublishGate.release();
			const [wipeRes, saveRes] = await Promise.all([wipePromise, savePromise]);

			expect(wipeRes.isErr()).toBe(true);
			expect(saveRes.isOk()).toBe(true);
			expect(store.get(SECRET_STORE_KEY)).toBe(SECRET);
			expect(store.get(MNEMONIC_STORE_KEY)).toBe(MNEMONIC);
			expect(clearPasskeyStateMock).not.toHaveBeenCalled();
		} finally {
			unpublishGate.release();
			await wipePromise.catch(() => undefined);
		}
	});

	it('S2 (H061): secret-only savePubkySecrets overlapping migration never resurrects cleared mnemonic', async () => {
		const { store, gateAt } = createPausableKeychain();
		store.set(LEGACY_STORE_KEY, LEGACY);

		// op#1 save sets secret, op#2 save verifies secret, op#3 save clears mnemonic (pause here).
		const saveGate = gateAt(3);
		const savePromise = savePubkySecrets({ pubky: PUBKY, secretKey: SECRET, mnemonic: '' });
		const migrationGate = gateAt(5);
		let migrationPromise: Promise<unknown> | undefined;
		try {
			await saveGate.reached;

			// Pause op#5 (before fix: migration reads pubky-secret after reading legacy; after fix: migration reads legacy after save finishes).
			migrationPromise = migratePubkyKeychainEntry(PUBKY);
			await flush();

			saveGate.release();
			const saveRes = await savePromise;
			migrationGate.release();
			const migrationRes = (await migrationPromise) as Awaited<
				ReturnType<typeof migratePubkyKeychainEntry>
			>;

			expect(saveRes.isOk()).toBe(true);
			expect(store.has(MNEMONIC_STORE_KEY)).toBe(false);
			expect(store.get(SECRET_STORE_KEY)).toBe(SECRET);
			expect(store.has(LEGACY_STORE_KEY)).toBe(false);
			expect(migrationRes.status).toBe('already_migrated');
		} finally {
			saveGate.release();
			migrationGate.release();
			await savePromise.catch(() => undefined);
			await migrationPromise?.catch(() => undefined);
		}
	});

	it('S2b (H061): concurrent savePubkySecrets with updated secrets is never clobbered by migration', async () => {
		const { store, gateAt } = createPausableKeychain();
		store.set(LEGACY_STORE_KEY, LEGACY);

		const migrationGate = gateAt(2);
		const migrationPromise = migratePubkyKeychainEntry(PUBKY);
		try {
			await migrationGate.reached;

			const savePromise = savePubkySecrets({
				pubky: PUBKY,
				secretKey: SECRET_ROTATED,
				mnemonic: MNEMONIC_ROTATED,
			});
			await flush();

			migrationGate.release();
			const [migrationRes, saveRes] = await Promise.all([migrationPromise, savePromise]);

			expect(migrationRes.status).toBe('migrated');
			expect(saveRes.isOk()).toBe(true);
			expect(store.get(SECRET_STORE_KEY)).toBe(SECRET_ROTATED);
			expect(store.get(MNEMONIC_STORE_KEY)).toBe(MNEMONIC_ROTATED);
			expect(store.has(LEGACY_STORE_KEY)).toBe(false);
		} finally {
			migrationGate.release();
			await migrationPromise.catch(() => undefined);
		}
	});

	it('S3 (H060/H061): resetPubkyKeychainData serialises after in-flight save and leaves store empty', async () => {
		const { store, gateAt } = createPausableKeychain();
		// op#1 sets secret, op#2 verifies secret, op#3 sets mnemonic (pause here).
		const saveGate = gateAt(3);
		const savePromise = savePubkySecrets({ pubky: PUBKY, secretKey: SECRET, mnemonic: MNEMONIC });
		try {
			await saveGate.reached;

			const resetPromise = resetPubkyKeychainData(PUBKY);
			await flush();
			saveGate.release();

			const [, resetRes] = await Promise.all([savePromise, resetPromise]);
			expect(resetRes.isOk()).toBe(true);
			expect(store.size).toBe(0);
		} finally {
			saveGate.release();
			await savePromise.catch(() => undefined);
		}
	});

	it('allows fresh savePubkySecrets after a completed wipeKeychain', async () => {
		const { store } = createPausableKeychain();
		store.set(LEGACY_STORE_KEY, LEGACY);

		const wipeRes = await wipeKeychain();
		expect(wipeRes.isOk()).toBe(true);
		expect(store.size).toBe(0);

		const saveRes = await savePubkySecrets({
			pubky: PUBKY,
			secretKey: SECRET_ROTATED,
			mnemonic: MNEMONIC_ROTATED,
		});
		expect(saveRes.isOk()).toBe(true);
		expect(store.get(SECRET_STORE_KEY)).toBe(SECRET_ROTATED);
		expect(store.get(MNEMONIC_STORE_KEY)).toBe(MNEMONIC_ROTATED);
	});

	it('H063: prunes native passkey identity state on owned delete, adopted delete, external prune, and wipe', async () => {
		const { store } = createPausableKeychain();
		store.set(SECRET_STORE_KEY, SECRET);

		// Owned delete -> resetPubkyKeychainData -> pruneIdentity
		await deletePubky(PUBKY, jest.fn());
		await flush();
		expect(pruneIdentityMock).toHaveBeenCalledWith(PUBKY);

		pruneIdentityMock.mockClear();
		// Adopted delete -> removeExternalPubky -> pruneIdentity
		(getPubkyDataFromStore as jest.Mock).mockReturnValue({ sourceApp: 'to.bitkit' });
		await deletePubky(EXTERNAL_PUBKY, jest.fn());
		expect(pruneIdentityMock).toHaveBeenCalledWith(EXTERNAL_PUBKY);

		pruneIdentityMock.mockClear();
		// Missing external pubky prune -> removeExternalPubky -> pruneIdentity
		const pubkys: TPubkys = {
			[PUBKY]: defaultPubkyState,
			[EXTERNAL_PUBKY]: { ...defaultPubkyState, sourceApp: 'to.bitkit' },
		};
		await pruneMissingExternalPubkys(pubkys, jest.fn());
		expect(pruneIdentityMock).toHaveBeenCalledWith(EXTERNAL_PUBKY);

		// Wipe -> clearPasskeyState
		const wipeRes = await wipeKeychain();
		expect(wipeRes.isOk()).toBe(true);
		expect(clearPasskeyStateMock).toHaveBeenCalledTimes(1);
	});

	it('H060: publishAllOwnedPubkys does not republish shared records after a concurrent wipeKeychain', async () => {
		const { store, gateAt } = createPausableKeychain();
		store.set(SECRET_STORE_KEY, SECRET);

		// op#1 reads pubky-secret:PUBKY during publishAllOwnedPubkys (pause here).
		const readGate = gateAt(1);
		const pubkys: TPubkys = { [PUBKY]: defaultPubkyState };
		const publishPromise = publishAllOwnedPubkys(pubkys);
		try {
			await readGate.reached;

			const wipePromise = wipeKeychain();
			await flush();

			readGate.release();
			const [, wipeRes] = await Promise.all([publishPromise, wipePromise]);

			expect(wipeRes.isOk()).toBe(true);
			expect(store.size).toBe(0);
			expect(publishOwnedPubky).not.toHaveBeenCalled();
		} finally {
			readGate.release();
			await publishPromise.catch(() => undefined);
		}
	});
});
