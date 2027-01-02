import { NativeModules, Platform } from 'react-native';
import Keychain from 'react-native-keychain';
import { err, ok, type Result } from '@synonymdev/result';
import {
	getKeychainAccessGroup,
	getPubkyKeychainData,
	getPubkyMnemonicKeyName,
	getPubkySecretKeyName,
	getPubkySigningSecret,
	isKeychainLockedError,
	migrateAllPubkyKeychainEntries,
	migratePubkyKeychainEntry,
	parseLegacyKeychainValue,
	resetPubkyKeychainData,
	savePubkySecrets,
	setSessionSecret,
	wipeKeychain,
} from '../src/utils/keychain';
import { unpublishAllOwnedPubkys } from '../src/utils/sharedPubky';
import { SHARED_PUBKY_SERVICE } from '../src/utils/constants';
import { defaultPubkyState } from '../src/store/shapes/pubky';
import type { TPubkys } from '../src/types/pubky';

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

jest.mock('../src/utils/sharedPubky', () => ({
	__esModule: true,
	unpublishAllOwnedPubkys: jest.fn(),
}));

jest.mock('../src/i18n', () => ({
	__esModule: true,
	default: { t: (key: string) => key },
}));

const PUBKY = 'ufibwbmed6jeq9k4p583go95wofakh9fwpp4k734trq79pd9u1uy';
const PUBKY_TWO = 'pbkdgr9ubmtpkrx9zjsgxhxd6zfkmqg1tgmnh1ysnnhzuxeaikoy';
const SECRET = 'a'.repeat(64);
const SECRET_DIGITS = '0123456789'.repeat(6) + '0123';
const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

type StoredEntry = {
	password: string;
	options?: Record<string, unknown>;
};

const makeStoreKey = (service: string, accessGroup?: string): string => `${accessGroup ?? ''}::${service}`;

const createMemoryKeychain = () => {
	const store = new Map<string, StoredEntry>();

	const getGenericPassword = Keychain.getGenericPassword as jest.Mock;
	const setGenericPassword = Keychain.setGenericPassword as jest.Mock;
	const resetGenericPassword = Keychain.resetGenericPassword as jest.Mock;
	const getAllGenericPasswordServices = Keychain.getAllGenericPasswordServices as jest.Mock;

	getGenericPassword.mockImplementation(async (options?: { service?: string; accessGroup?: string }) => {
		const entry = store.get(makeStoreKey(options?.service ?? '', options?.accessGroup));
		if (!entry) return false;
		return {
			service: options?.service ?? '',
			username: options?.service ?? '',
			password: entry.password,
			storage: 'keychain',
		};
	});

	setGenericPassword.mockImplementation(
		async (
			_username: string,
			password: string,
			options?: { service?: string; accessGroup?: string } & Record<string, unknown>,
		) => {
			store.set(makeStoreKey(options?.service ?? '', options?.accessGroup), { password, options });
			return { service: options?.service ?? '', storage: 'keychain' };
		},
	);

	resetGenericPassword.mockImplementation(async (options?: { service?: string; accessGroup?: string }) => {
		store.delete(makeStoreKey(options?.service ?? '', options?.accessGroup));
		return true;
	});

	getAllGenericPasswordServices.mockImplementation(async () =>
		[...store.keys()].map(compound => compound.split('::')[1]),
	);

	return store;
};

describe('H1 keychain hardening', () => {
	let originalPrefix: string | undefined;

	beforeEach(() => {
		jest.clearAllMocks();
		originalPrefix = NativeModules.AppInfo?.appIdentifierPrefix;
		NativeModules.AppInfo.appIdentifierPrefix = 'TEAM123456.';
		jest.replaceProperty(Platform, 'OS', 'ios');
		(unpublishAllOwnedPubkys as jest.Mock).mockResolvedValue(ok(undefined));
	});

	afterEach(() => {
		if (originalPrefix === undefined) {
			delete NativeModules.AppInfo.appIdentifierPrefix;
		} else {
			NativeModules.AppInfo.appIdentifierPrefix = originalPrefix;
		}
		jest.restoreAllMocks();
	});

	describe('platform-specific storage options and access-group isolation', () => {
		it('writes iOS secrets to the passkey group and mnemonics/sessions to the private group with WhenUnlockedThisDeviceOnly and no cloudSync key', async () => {
			const store = createMemoryKeychain();
			const saveRes = await savePubkySecrets({ pubky: PUBKY, secretKey: SECRET, mnemonic: MNEMONIC });
			expect(saveRes.isOk()).toBe(true);
			await setSessionSecret({ pubky: PUBKY, sessionId: 'sess-1', sessionSecret: 'grant-secret' });

			const secretEntry = store.get(makeStoreKey(getPubkySecretKeyName(PUBKY), 'TEAM123456.app.pubkyring.passkey'));
			const mnemonicEntry = store.get(makeStoreKey(getPubkyMnemonicKeyName(PUBKY), 'TEAM123456.app.pubkyring'));
			const sessionEntry = store.get(makeStoreKey(`pubky-session:${PUBKY}:sess-1`, 'TEAM123456.app.pubkyring'));

			expect(secretEntry?.password).toBe(SECRET);
			expect(secretEntry?.options).toEqual({
				service: `pubky-secret:${PUBKY}`,
				accessGroup: 'TEAM123456.app.pubkyring.passkey',
				accessible: 'AccessibleWhenUnlockedThisDeviceOnly',
			});
			// cloudSync MUST NOT be present (not even false) because RNKeychainManager.m treats @NO as truthy.
			expect('cloudSync' in (secretEntry?.options ?? {})).toBe(false);

			expect(mnemonicEntry?.password).toBe(MNEMONIC);
			expect(mnemonicEntry?.options).toEqual({
				service: `pubky-mnemonic:${PUBKY}`,
				accessGroup: 'TEAM123456.app.pubkyring',
				accessible: 'AccessibleWhenUnlockedThisDeviceOnly',
			});
			expect('cloudSync' in (mnemonicEntry?.options ?? {})).toBe(false);

			// Extension access group must NEVER contain the mnemonic or session secret.
			expect(store.get(makeStoreKey(getPubkyMnemonicKeyName(PUBKY), 'TEAM123456.app.pubkyring.passkey'))).toBeUndefined();
			expect(store.get(makeStoreKey(PUBKY, 'TEAM123456.app.pubkyring.passkey'))).toBeUndefined();
			expect(sessionEntry?.options).toEqual({
				service: `pubky-session:${PUBKY}:sess-1`,
				accessGroup: 'TEAM123456.app.pubkyring',
				accessible: 'AccessibleWhenUnlockedThisDeviceOnly',
			});
		});

		it('writes Android entries with AES_GCM_NO_AUTH and SECURE_SOFTWARE without iOS accessGroup', async () => {
			jest.replaceProperty(Platform, 'OS', 'android');
			const store = createMemoryKeychain();
			expect(getKeychainAccessGroup('passkey')).toBeUndefined();
			expect(getKeychainAccessGroup('private')).toBeUndefined();

			const saveRes = await savePubkySecrets({ pubky: PUBKY, secretKey: SECRET, mnemonic: MNEMONIC });
			expect(saveRes.isOk()).toBe(true);

			const secretEntry = store.get(makeStoreKey(getPubkySecretKeyName(PUBKY)));
			const mnemonicEntry = store.get(makeStoreKey(getPubkyMnemonicKeyName(PUBKY)));
			expect(secretEntry?.password).toBe(SECRET);
			expect(secretEntry?.options).toEqual({
				service: `pubky-secret:${PUBKY}`,
				storage: 'KeystoreAESGCM_NoAuth',
				securityLevel: 'SECURE_SOFTWARE',
			});
			expect(mnemonicEntry?.password).toBe(MNEMONIC);
			expect(mnemonicEntry?.options).toEqual({
				service: `pubky-mnemonic:${PUBKY}`,
				storage: 'KeystoreAESGCM_NoAuth',
				securityLevel: 'SECURE_SOFTWARE',
			});
		});
	});

	describe('secret-only signing reads vs export reads', () => {
		it('getPubkySigningSecret reads only pubky-secret and never reads pubky-mnemonic', async () => {
			createMemoryKeychain();
			await savePubkySecrets({ pubky: PUBKY, secretKey: SECRET, mnemonic: MNEMONIC });
			jest.clearAllMocks();

			const res = await getPubkySigningSecret(PUBKY);
			expect(res.isOk()).toBe(true);
			if (res.isOk()) expect(res.value).toBe(SECRET);

			expect(Keychain.getGenericPassword).toHaveBeenCalledTimes(1);
			expect(Keychain.getGenericPassword).toHaveBeenCalledWith({
				service: `pubky-secret:${PUBKY}`,
				accessGroup: 'TEAM123456.app.pubkyring.passkey',
			});
		});

		it('getPubkyKeychainData reads both secret and mnemonic when present, and empty mnemonic for file-imported keys', async () => {
			createMemoryKeychain();
			await savePubkySecrets({ pubky: PUBKY, secretKey: SECRET, mnemonic: MNEMONIC });
			await savePubkySecrets({ pubky: PUBKY_TWO, secretKey: SECRET, mnemonic: '' });

			const full = await getPubkyKeychainData(PUBKY);
			expect(full.isOk()).toBe(true);
			if (full.isOk()) expect(full.value).toEqual({ secretKey: SECRET, mnemonic: MNEMONIC });

			const noMnemonic = await getPubkyKeychainData(PUBKY_TWO);
			expect(noMnemonic.isOk()).toBe(true);
			if (noMnemonic.isOk()) expect(noMnemonic.value).toEqual({ secretKey: SECRET, mnemonic: '' });
		});
	});

	describe('safe, idempotent migration', () => {
		it('migrates legacy JSON {secretKey, mnemonic}: writes split items, verifies read-back, then deletes legacy', async () => {
			const store = createMemoryKeychain();
			store.set(makeStoreKey(PUBKY, 'TEAM123456.app.pubkyring'), {
				password: JSON.stringify({ secretKey: SECRET, mnemonic: MNEMONIC }),
			});

			const result = await migratePubkyKeychainEntry(PUBKY);
			expect(result).toEqual({
				status: 'migrated',
				data: { secretKey: SECRET, mnemonic: MNEMONIC },
				legacyRemoved: true,
			});

			expect(store.get(makeStoreKey(getPubkySecretKeyName(PUBKY), 'TEAM123456.app.pubkyring.passkey'))?.password).toBe(
				SECRET,
			);
			expect(store.get(makeStoreKey(getPubkyMnemonicKeyName(PUBKY), 'TEAM123456.app.pubkyring'))?.password).toBe(
				MNEMONIC,
			);
			expect(store.get(makeStoreKey(PUBKY, 'TEAM123456.app.pubkyring'))).toBeUndefined();

			// Idempotent on subsequent runs.
			const second = await migratePubkyKeychainEntry(PUBKY);
			expect(second).toEqual({ status: 'already_migrated' });
		});

		it('migrates very old bare-secret legacy entries (including all-digit hex) without writing an empty mnemonic', async () => {
			const store = createMemoryKeychain();
			store.set(makeStoreKey(PUBKY, 'TEAM123456.app.pubkyring'), { password: SECRET_DIGITS });

			expect(parseLegacyKeychainValue(SECRET_DIGITS)).toEqual({ secretKey: SECRET_DIGITS, mnemonic: '' });

			const result = await migratePubkyKeychainEntry(PUBKY);
			expect(result).toEqual({
				status: 'migrated',
				data: { secretKey: SECRET_DIGITS, mnemonic: '' },
				legacyRemoved: true,
			});

			expect(store.get(makeStoreKey(getPubkySecretKeyName(PUBKY), 'TEAM123456.app.pubkyring.passkey'))?.password).toBe(
				SECRET_DIGITS,
			);
			expect(store.get(makeStoreKey(getPubkyMnemonicKeyName(PUBKY), 'TEAM123456.app.pubkyring'))).toBeUndefined();
			expect(store.get(makeStoreKey(PUBKY, 'TEAM123456.app.pubkyring'))).toBeUndefined();
		});

		it('never deletes the legacy entry if read-back verification fails after writing the new secret', async () => {
			const store = createMemoryKeychain();
			const legacyKey = makeStoreKey(PUBKY, 'TEAM123456.app.pubkyring');
			store.set(legacyKey, { password: JSON.stringify({ secretKey: SECRET, mnemonic: MNEMONIC }) });

			const realGet = (Keychain.getGenericPassword as jest.Mock).getMockImplementation()!;
			let secretReads = 0;
			(Keychain.getGenericPassword as jest.Mock).mockImplementation(async options => {
				if (options?.service === getPubkySecretKeyName(PUBKY)) {
					secretReads += 1;
					// First read: not found before write; second read (verification): corrupt value.
					if (secretReads === 2) {
						return { service: options.service, username: options.service, password: 'corrupted' };
					}
				}
				return realGet(options);
			});

			const result = await migratePubkyKeychainEntry(PUBKY);
			expect(result.status).toBe('failed');
			// Legacy entry must still be completely intact!
			expect(store.get(legacyKey)?.password).toBe(JSON.stringify({ secretKey: SECRET, mnemonic: MNEMONIC }));
		});

		it('aborts without deleting legacy entry when device is locked (iOS -25308 / Android Keystore) and succeeds once unlocked', async () => {
			const store = createMemoryKeychain();
			const legacyKey = makeStoreKey(PUBKY, 'TEAM123456.app.pubkyring');
			store.set(legacyKey, { password: JSON.stringify({ secretKey: SECRET, mnemonic: MNEMONIC }) });

			const lockedError = Object.assign(new Error('User interaction is not allowed.'), { code: '-25308' });
			expect(isKeychainLockedError(lockedError)).toBe(true);
			expect(isKeychainLockedError({ code: 'E_KEYSTORE_ACCESS_ERROR', message: 'Keystore locked' })).toBe(true);

			const realGet = (Keychain.getGenericPassword as jest.Mock).getMockImplementation()!;
			(Keychain.getGenericPassword as jest.Mock).mockRejectedValueOnce(lockedError);

			const pubkys: TPubkys = { [PUBKY]: defaultPubkyState };
			const lockedSummary = await migrateAllPubkyKeychainEntries(pubkys);
			expect(lockedSummary).toEqual({ migrated: 0, alreadyMigrated: 0, deferred: 1, failed: 0 });
			expect(store.get(legacyKey)).toBeDefined();

			// Restore unlocked keychain and retry.
			(Keychain.getGenericPassword as jest.Mock).mockImplementation(realGet);
			const unlockedSummary = await migrateAllPubkyKeychainEntries(pubkys);
			expect(unlockedSummary).toEqual({ migrated: 1, alreadyMigrated: 0, deferred: 0, failed: 0 });
			expect(store.get(legacyKey)).toBeUndefined();
			expect(store.get(makeStoreKey(getPubkySecretKeyName(PUBKY), 'TEAM123456.app.pubkyring.passkey'))?.password).toBe(
				SECRET,
			);
			expect(store.get(makeStoreKey(getPubkyMnemonicKeyName(PUBKY), 'TEAM123456.app.pubkyring'))?.password).toBe(
				MNEMONIC,
			);
		});

		it('recovers cleanly from a mid-migration crash after writing secret but before writing mnemonic', async () => {
			const store = createMemoryKeychain();
			// Simulate crash state D1: new secret written, mnemonic missing, legacy still intact.
			store.set(makeStoreKey(getPubkySecretKeyName(PUBKY), 'TEAM123456.app.pubkyring.passkey'), {
				password: SECRET,
			});
			store.set(makeStoreKey(PUBKY, 'TEAM123456.app.pubkyring'), {
				password: JSON.stringify({ secretKey: SECRET, mnemonic: MNEMONIC }),
			});

			// Even if user opens recovery phrase export directly before startup migration finishes:
			const dataRes = await getPubkyKeychainData(PUBKY);
			expect(dataRes.isOk()).toBe(true);
			if (dataRes.isOk()) {
				expect(dataRes.value).toEqual({ secretKey: SECRET, mnemonic: MNEMONIC });
			}
			expect(store.get(makeStoreKey(getPubkyMnemonicKeyName(PUBKY), 'TEAM123456.app.pubkyring'))?.password).toBe(
				MNEMONIC,
			);
			expect(store.get(makeStoreKey(PUBKY, 'TEAM123456.app.pubkyring'))).toBeUndefined();
		});

		it('recovers cleanly from a crash after writing both split entries but before deleting legacy', async () => {
			const store = createMemoryKeychain();
			store.set(makeStoreKey(getPubkySecretKeyName(PUBKY), 'TEAM123456.app.pubkyring.passkey'), {
				password: SECRET,
			});
			store.set(makeStoreKey(getPubkyMnemonicKeyName(PUBKY), 'TEAM123456.app.pubkyring'), {
				password: MNEMONIC,
			});
			store.set(makeStoreKey(PUBKY, 'TEAM123456.app.pubkyring'), {
				password: JSON.stringify({ secretKey: SECRET, mnemonic: MNEMONIC }),
			});

			const setMock = Keychain.setGenericPassword as jest.Mock;
			const result = await migratePubkyKeychainEntry(PUBKY);
			expect(result).toEqual({
				status: 'migrated',
				data: { secretKey: SECRET, mnemonic: MNEMONIC },
				legacyRemoved: true,
			});
			// Both split items already matched by read-back, so no redundant rewrite occurred.
			expect(setMock).not.toHaveBeenCalled();
			expect(store.get(makeStoreKey(PUBKY, 'TEAM123456.app.pubkyring'))).toBeUndefined();
		});

		it('marks migration deferred when legacy cleanup fails so a later foreground retry finishes deletion', async () => {
			const store = createMemoryKeychain();
			store.set(makeStoreKey(PUBKY, 'TEAM123456.app.pubkyring'), {
				password: JSON.stringify({ secretKey: SECRET, mnemonic: MNEMONIC }),
			});

			const realReset = (Keychain.resetGenericPassword as jest.Mock).getMockImplementation()!;
			(Keychain.resetGenericPassword as jest.Mock).mockRejectedValueOnce(new Error('temporary error'));

			const pubkys: TPubkys = { [PUBKY]: defaultPubkyState };
			const first = await migrateAllPubkyKeychainEntries(pubkys);
			expect(first).toEqual({ migrated: 1, alreadyMigrated: 0, deferred: 1, failed: 0 });
			expect(store.get(makeStoreKey(PUBKY, 'TEAM123456.app.pubkyring'))).toBeDefined();

			(Keychain.resetGenericPassword as jest.Mock).mockImplementation(realReset);
			const retry = await migrateAllPubkyKeychainEntries(pubkys);
			expect(retry).toEqual({ migrated: 1, alreadyMigrated: 0, deferred: 0, failed: 0 });
			expect(store.get(makeStoreKey(PUBKY, 'TEAM123456.app.pubkyring'))).toBeUndefined();
		});

		it('coalesces concurrent migrations for the same pubky without racing', async () => {
			const store = createMemoryKeychain();
			store.set(makeStoreKey(PUBKY, 'TEAM123456.app.pubkyring'), {
				password: JSON.stringify({ secretKey: SECRET, mnemonic: MNEMONIC }),
			});

			const [a, b, c] = await Promise.all([
				migratePubkyKeychainEntry(PUBKY),
				migratePubkyKeychainEntry(PUBKY),
				migratePubkyKeychainEntry(PUBKY),
			]);
			expect(a).toEqual(b);
			expect(b).toEqual(c);
			expect(Keychain.setGenericPassword).toHaveBeenCalledTimes(2); // once for secret, once for mnemonic
		});

		it('skips adopted external pubkys during batch migration', async () => {
			createMemoryKeychain();
			const pubkys: TPubkys = {
				[PUBKY]: { ...defaultPubkyState, sourceApp: 'to.bitkit' },
			};
			const summary = await migrateAllPubkyKeychainEntries(pubkys);
			expect(summary).toEqual({ migrated: 0, alreadyMigrated: 0, deferred: 0, failed: 0 });
			expect(Keychain.getGenericPassword).not.toHaveBeenCalled();
		});

		it('fails closed on corrupt JSON legacy entry without deleting it', async () => {
			const store = createMemoryKeychain();
			const legacyKey = makeStoreKey(PUBKY, 'TEAM123456.app.pubkyring');
			store.set(legacyKey, { password: '{"secretKey":""}' });

			const res = await migratePubkyKeychainEntry(PUBKY);
			expect(res.status).toBe('failed');
			expect(store.get(legacyKey)).toBeDefined();
		});
	});

	describe('secret-only reimport legacy cleanup fallback', () => {
		const OLD_SECRET = 'c'.repeat(64);

		it.each([
			['throws on legacy delete', async () => { throw new Error('reset failed'); }],
			['returns false on legacy delete', async () => false],
		])(
			'overwrites legacy record with secret-only value when secret-only reimport %s, and keeps its mnemonic',
			async (_label, legacyResetImpl) => {
				const store = createMemoryKeychain();
				const legacyKey = makeStoreKey(PUBKY, 'TEAM123456.app.pubkyring');
				const secretKey = makeStoreKey(getPubkySecretKeyName(PUBKY), 'TEAM123456.app.pubkyring.passkey');
				const mnemonicKey = makeStoreKey(getPubkyMnemonicKeyName(PUBKY), 'TEAM123456.app.pubkyring');

				store.set(legacyKey, {
					password: JSON.stringify({ secretKey: OLD_SECRET, mnemonic: MNEMONIC }),
				});

				const resetMock = Keychain.resetGenericPassword as jest.Mock;
				const baseReset = resetMock.getMockImplementation()!;
				resetMock.mockImplementation(async (options?: { service?: string; accessGroup?: string }) => {
					if (options?.service === PUBKY) {
						return await legacyResetImpl();
					}
					return await baseReset(options);
				});

				const saveRes = await savePubkySecrets({ pubky: PUBKY, secretKey: SECRET, mnemonic: '' });
				expect(saveRes.isOk()).toBe(true);
				expect(store.get(secretKey)?.password).toBe(SECRET);
				expect(store.get(mnemonicKey)?.password).toBe(MNEMONIC);
				expect(store.get(legacyKey)?.password).toBe(SECRET);

				// Restore normal delete and verify a later migration or read never overwrites the split entries.
				resetMock.mockImplementation(baseReset);
				await migratePubkyKeychainEntry(PUBKY);
				const dataRes = await getPubkyKeychainData(PUBKY);
				expect(dataRes.isOk()).toBe(true);
				if (dataRes.isOk()) {
					expect(dataRes.value).toEqual({ secretKey: SECRET, mnemonic: MNEMONIC });
				}
				expect(store.get(mnemonicKey)?.password).toBe(MNEMONIC);
				expect(store.get(secretKey)?.password).toBe(SECRET);
				expect(store.get(legacyKey)).toBeUndefined();
			},
		);

		it('returns an error when deleting and overwriting the legacy record both fail', async () => {
			const store = createMemoryKeychain();
			const legacyKey = makeStoreKey(PUBKY, 'TEAM123456.app.pubkyring');
			store.set(legacyKey, {
				password: JSON.stringify({ secretKey: OLD_SECRET, mnemonic: MNEMONIC }),
			});

			const resetMock = Keychain.resetGenericPassword as jest.Mock;
			const baseReset = resetMock.getMockImplementation()!;
			resetMock.mockImplementation(async (options?: { service?: string; accessGroup?: string }) => {
				if (options?.service === PUBKY) {
					throw new Error('reset failed');
				}
				return await baseReset(options);
			});

			const setMock = Keychain.setGenericPassword as jest.Mock;
			const baseSet = setMock.getMockImplementation()!;
			setMock.mockImplementation(
				async (
					username: string,
					password: string,
					options?: { service?: string; accessGroup?: string } & Record<string, unknown>,
				) => {
					if (options?.service === PUBKY) {
						throw new Error('overwrite failed');
					}
					return await baseSet(username, password, options);
				},
			);

			const saveRes = await savePubkySecrets({ pubky: PUBKY, secretKey: SECRET, mnemonic: '' });
			expect(saveRes.isErr()).toBe(true);
			expect(JSON.parse(store.get(legacyKey)!.password)).toEqual({ secretKey: OLD_SECRET, mnemonic: MNEMONIC });
		});

		it('keeps the recovery phrase when saving the key again without one fails', async () => {
			const store = createMemoryKeychain();
			await savePubkySecrets({ pubky: PUBKY, secretKey: SECRET, mnemonic: MNEMONIC });
			const legacyKey = makeStoreKey(PUBKY, 'TEAM123456.app.pubkyring');
			store.set(legacyKey, { password: SECRET });

			const resetMock = Keychain.resetGenericPassword as jest.Mock;
			const baseReset = resetMock.getMockImplementation()!;
			resetMock.mockImplementation(async (options?: { service?: string; accessGroup?: string }) => {
				if (options?.service === PUBKY) throw new Error('reset failed');
				return await baseReset(options);
			});
			const setMock = Keychain.setGenericPassword as jest.Mock;
			const baseSet = setMock.getMockImplementation()!;
			setMock.mockImplementation(async (username: string, password: string, options?: { service?: string }) => {
				if (options?.service === PUBKY) throw new Error('overwrite failed');
				return await baseSet(username, password, options);
			});

			expect((await savePubkySecrets({ pubky: PUBKY, secretKey: SECRET, mnemonic: '' })).isErr()).toBe(true);
			resetMock.mockImplementation(baseReset);
			setMock.mockImplementation(baseSet);
			store.delete(legacyKey);
			const kept = await getPubkyKeychainData(PUBKY);
			expect(kept.isOk() && kept.value).toEqual({ secretKey: SECRET, mnemonic: MNEMONIC });
		});

		it.each([
			[
				'it cannot be written to its own entry',
				'setGenericPassword' as const,
				getPubkyMnemonicKeyName(PUBKY),
				'User interaction is not allowed.',
			],
			[
				'the older record cannot be read yet',
				'getGenericPassword' as const,
				PUBKY,
				'User interaction is not allowed.',
			],
			['the older record cannot be read', 'getGenericPassword' as const, PUBKY, 'keychain error'],
		])('keeps the recovery phrase that only an older record holds when %s', async (_, method, service, message) => {
			const store = createMemoryKeychain();
			store.set(makeStoreKey(PUBKY, 'TEAM123456.app.pubkyring'), {
				password: JSON.stringify({ secretKey: SECRET, mnemonic: MNEMONIC }),
			});
			const mock = Keychain[method] as jest.Mock;
			const base = mock.getMockImplementation()!;
			mock.mockImplementation(async (...args: unknown[]) => {
				if ((args.at(-1) as { service?: string }).service === service) throw new Error(message);
				return await base(...args);
			});

			expect((await savePubkySecrets({ pubky: PUBKY, secretKey: SECRET, mnemonic: '' })).isErr()).toBe(true);
			mock.mockImplementation(base);
			const kept = await getPubkyKeychainData(PUBKY);
			expect(kept.isOk() && kept.value).toEqual({ secretKey: SECRET, mnemonic: MNEMONIC });
		});

		it.each([
			['takes the key back that it added', undefined, undefined],
			['leaves a key that was there', 'entry', { secretKey: SECRET, mnemonic: '' }],
			// Its place is empty by then.
			['leaves what an older record held', 'older', { secretKey: SECRET, mnemonic: MNEMONIC }],
		])('%s when what follows the save fails', async (_, stored, kept) => {
			const store = createMemoryKeychain();
			if (stored === 'entry') await savePubkySecrets({ pubky: PUBKY, secretKey: SECRET });
			if (stored === 'older') {
				store.set(makeStoreKey(PUBKY, 'TEAM123456.app.pubkyring'), {
					password: JSON.stringify({ secretKey: SECRET, mnemonic: MNEMONIC }),
				});
			}
			const seen: unknown[] = [];
			const confirm = async (): Promise<Result<void>> => {
				seen.push(store.get(makeStoreKey(getPubkySecretKeyName(PUBKY), 'TEAM123456.app.pubkyring.passkey'))?.password);
				return err('disk full');
			};
			const saved = await savePubkySecrets({ pubky: PUBKY, secretKey: SECRET, confirm });
			expect(saved.isErr() && saved.error.message).toBe('disk full');
			expect(seen).toEqual([SECRET]);
			const left = await getPubkyKeychainData(PUBKY);
			expect(left.isOk() ? left.value : undefined).toEqual(kept);
		});

		it.each(['its own entry', 'an older record'])(
			'keeps the recovery phrase in %s when a reset on Android ends halfway',
			async place => {
				const store = createMemoryKeychain();
				if (place === 'an older record') {
					store.set(makeStoreKey(PUBKY, 'TEAM123456.app.pubkyring'), {
						password: JSON.stringify({ secretKey: SECRET, mnemonic: MNEMONIC }),
					});
				} else {
					await savePubkySecrets({ pubky: PUBKY, secretKey: SECRET, mnemonic: MNEMONIC });
				}
				// The entry's encryption key goes first. When the entry can't be removed then, it stays unreadable.
				const phraseKey = makeStoreKey(getPubkyMnemonicKeyName(PUBKY), 'TEAM123456.app.pubkyring');
				const resetMock = Keychain.resetGenericPassword as jest.Mock;
				const baseReset = resetMock.getMockImplementation()!;
				resetMock.mockImplementation(async (options?: { service?: string }) => {
					if (options?.service !== getPubkyMnemonicKeyName(PUBKY)) return await baseReset(options);
					store.delete(phraseKey);
					throw new Error('no space left');
				});

				await savePubkySecrets({ pubky: PUBKY, secretKey: SECRET, mnemonic: '' });
				const kept = await getPubkyKeychainData(PUBKY);
				expect(kept.isOk() && kept.value).toEqual({ secretKey: SECRET, mnemonic: MNEMONIC });
			},
		);

		it.each([false, true])(
			'keeps the stored key and phrase when an import of the same key cannot be written (locked: %s)',
			async locked => {
				const store = createMemoryKeychain();
				expect((await savePubkySecrets({ pubky: PUBKY, secretKey: SECRET, mnemonic: MNEMONIC })).isOk()).toBe(true);
				// iOS deletes the entry before it adds the new one.
				(Keychain.setGenericPassword as jest.Mock).mockImplementation(async (_, __, options) => {
					store.delete(makeStoreKey(options.service, options.accessGroup));
					throw new Error('User interaction is not allowed.');
				});
				const readMock = Keychain.getGenericPassword as jest.Mock;
				const baseRead = readMock.getMockImplementation()!;
				if (locked) readMock.mockRejectedValue(new Error('User interaction is not allowed.'));

				const again = await savePubkySecrets({ pubky: PUBKY, secretKey: SECRET, mnemonic: MNEMONIC });
				expect(again.isOk()).toBe(!locked);
				readMock.mockImplementation(baseRead);
				const kept = await getPubkyKeychainData(PUBKY);
				expect(kept.isOk() && kept.value).toEqual({ secretKey: SECRET, mnemonic: MNEMONIC });
			},
		);

		it('succeeds without creating a legacy record when legacy delete fails and no legacy record exists', async () => {
			const store = createMemoryKeychain();
			const legacyKey = makeStoreKey(PUBKY, 'TEAM123456.app.pubkyring');

			const resetMock = Keychain.resetGenericPassword as jest.Mock;
			const baseReset = resetMock.getMockImplementation()!;
			resetMock.mockImplementation(async (options?: { service?: string; accessGroup?: string }) => {
				if (options?.service === PUBKY) {
					return false;
				}
				return await baseReset(options);
			});

			const saveRes = await savePubkySecrets({ pubky: PUBKY, secretKey: SECRET, mnemonic: '' });
			expect(saveRes.isOk()).toBe(true);
			expect(store.get(legacyKey)).toBeUndefined();
		});

		it('returns an error when legacy delete fails and reading the legacy entry also errors', async () => {
			createMemoryKeychain();

			const resetMock = Keychain.resetGenericPassword as jest.Mock;
			const baseReset = resetMock.getMockImplementation()!;
			resetMock.mockImplementation(async (options?: { service?: string; accessGroup?: string }) => {
				if (options?.service === PUBKY) {
					throw new Error('reset failed');
				}
				return await baseReset(options);
			});

			const getMock = Keychain.getGenericPassword as jest.Mock;
			const baseGet = getMock.getMockImplementation()!;
			getMock.mockImplementation(async (options?: { service?: string; accessGroup?: string }) => {
				if (options?.service === PUBKY) {
					throw new Error('keychain locked');
				}
				return await baseGet(options);
			});

			const saveRes = await savePubkySecrets({ pubky: PUBKY, secretKey: SECRET, mnemonic: '' });
			expect(saveRes.isErr()).toBe(true);
		});
	});

	describe('deletion and wipe across both access groups', () => {
		it('resetPubkyKeychainData removes secret, mnemonic, and legacy records', async () => {
			const store = createMemoryKeychain();
			store.set(makeStoreKey(getPubkySecretKeyName(PUBKY), 'TEAM123456.app.pubkyring.passkey'), {
				password: SECRET,
			});
			store.set(makeStoreKey(getPubkyMnemonicKeyName(PUBKY), 'TEAM123456.app.pubkyring'), {
				password: MNEMONIC,
			});
			store.set(makeStoreKey(PUBKY, 'TEAM123456.app.pubkyring'), { password: SECRET });

			const res = await resetPubkyKeychainData(PUBKY);
			expect(res.isOk()).toBe(true);
			expect(store.size).toBe(0);
		});

		it('wipeKeychain clears split secrets, mnemonics, ceremony keys in both groups, and leaves shared service alone', async () => {
			const store = createMemoryKeychain();
			store.set(makeStoreKey(getPubkySecretKeyName(PUBKY), 'TEAM123456.app.pubkyring.passkey'), {
				password: SECRET,
			});
			store.set(makeStoreKey(getPubkyMnemonicKeyName(PUBKY), 'TEAM123456.app.pubkyring'), {
				password: MNEMONIC,
			});
			store.set(makeStoreKey('pubky-passkey-ceremony', 'TEAM123456.app.pubkyring.passkey'), {
				password: 'ceremony-new',
			});
			store.set(makeStoreKey('pubky-passkey-ceremony', 'TEAM123456.app.pubkyring'), {
				password: 'ceremony-old',
			});
			store.set(makeStoreKey(SHARED_PUBKY_SERVICE, 'TEAM123456.pubky.shared'), {
				password: 'bitkit-owned',
			});

			const res = await wipeKeychain();
			expect(res.isOk()).toBe(true);
			expect([...store.keys()]).toEqual([makeStoreKey(SHARED_PUBKY_SERVICE, 'TEAM123456.pubky.shared')]);
		});
	});
});
