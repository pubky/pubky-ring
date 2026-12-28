import { Platform } from 'react-native';
import Keychain, {
	type ACCESSIBLE,
	type BaseOptions,
	type SECURITY_LEVEL,
	type SetOptions,
	type STORAGE_TYPE,
} from 'react-native-keychain';
import { err, ok, Result } from '@synonymdev/result';
import { SHARED_PUBKY_SERVICE } from './constants';
import { getAppIdentifierPrefix } from './appInfo';
import { unpublishAllOwnedPubkys } from './sharedPubky';
import { clearPasskeyState, prunePasskeyIdentity } from '../passkey/native';
import type { IKeychainData, TPubkys } from '../types/pubky';
import i18n from '../i18n';

const SESSION_SECRET_KEY_PREFIX = 'pubky-session';
const PUBKY_SECRET_KEY_PREFIX = 'pubky-secret';
const PUBKY_MNEMONIC_KEY_PREFIX = 'pubky-mnemonic';
const CEREMONY_KEY_SERVICE = 'pubky-passkey-ceremony';

const PRIVATE_ACCESS_GROUP_SUFFIX = 'app.pubkyring';
const PASSKEY_ACCESS_GROUP_SUFFIX = 'app.pubkyring.passkey';

const ACCESSIBLE_WHEN_UNLOCKED_THIS_DEVICE_ONLY = (Keychain?.ACCESSIBLE?.WHEN_UNLOCKED_THIS_DEVICE_ONLY ??
	'AccessibleWhenUnlockedThisDeviceOnly') as ACCESSIBLE;
const ANDROID_STORAGE_AES_GCM_NO_AUTH = (Keychain?.STORAGE_TYPE?.AES_GCM_NO_AUTH ??
	'KeystoreAESGCM_NoAuth') as STORAGE_TYPE;
const ANDROID_SECURITY_LEVEL_SECURE_SOFTWARE = (Keychain?.SECURITY_LEVEL?.SECURE_SOFTWARE ??
	'SECURE_SOFTWARE') as SECURITY_LEVEL;

const LOCKED_IOS_ERROR_CODES = new Set(['-25308', '-25291', '-25293']);

export type KeychainScope = 'private' | 'passkey';

export type PubkyMigrationResult =
	| { status: 'migrated'; data: IKeychainData; legacyRemoved: boolean }
	| { status: 'already_migrated' }
	| { status: 'deferred'; locked: boolean; message: string }
	| { status: 'failed'; message: string };

export type PubkyMigrationSummary = {
	migrated: number;
	alreadyMigrated: number;
	deferred: number;
	failed: number;
};

type KeychainReadOutcome =
	| { status: 'found'; value: string }
	| { status: 'not_found' }
	| { status: 'error'; locked: boolean; error: unknown };

type KeychainWriteOutcome =
	| { status: 'ok' }
	| { status: 'error'; locked: boolean; message: string };

const inFlightPubkyMigrations = new Map<string, Promise<PubkyMigrationResult>>();
const pubkyLockTails = new Map<string, Promise<void>>();
let keychainWipeEpoch = 0;
let activePubkyOpCount = 0;
let pendingWipeCount = 0;
let wipeLockTail: Promise<void> = Promise.resolve();
const idleWaiters: Array<() => void> = [];
const wipeDoneWaiters: Array<() => void> = [];

/** Monotonic counter incremented whenever `wipeKeychain()` completes its unpublish step. */
export const getKeychainWipeEpoch = (): number => keychainWipeEpoch;

/** True when a wipe is currently pending/running or has completed since `sinceEpoch`. */
export const isKeychainWipeActiveOrCompleted = (sinceEpoch: number): boolean =>
	pendingWipeCount > 0 || keychainWipeEpoch !== sinceEpoch;

const waitForPendingWipes = async (): Promise<void> => {
	while (pendingWipeCount > 0) {
		await new Promise<void>(resolve => {
			wipeDoneWaiters.push(resolve);
		});
	}
};

const notifyWipeDoneWaiters = (): void => {
	if (pendingWipeCount > 0) return;
	const waiters = wipeDoneWaiters.splice(0, wipeDoneWaiters.length);
	for (const resolve of waiters) {
		resolve();
	}
};

const waitForActivePubkyOps = async (): Promise<void> => {
	while (activePubkyOpCount > 0) {
		await new Promise<void>(resolve => {
			idleWaiters.push(resolve);
		});
	}
};

const notifyIdleWaiters = (): void => {
	if (activePubkyOpCount > 0) return;
	const waiters = idleWaiters.splice(0, idleWaiters.length);
	for (const resolve of waiters) {
		resolve();
	}
};

/**
 * Serialises lifecycle operations for a single pubky (migrate, save, read-with-migration,
 * reset) and coordinates with `wipeKeychain()`:
 * - Waits for any pending/active wipe before starting work.
 * - Holds an exclusive FIFO lock per pubky so migrate, save, and reset cannot interleave.
 * - Reports `wasWiped: true` when a wipe succeeded between invocation and lock acquisition
 *   so stale pre-wipe operations abort without writing keys back.
 */
const withPubkyKeychainLock = <T>(
	pubky: string,
	fn: (context: { entryEpoch: number; wasWiped: boolean }) => Promise<T>,
): Promise<T> => {
	const entryEpoch = keychainWipeEpoch;
	const prevTail = pubkyLockTails.get(pubky) ?? Promise.resolve();
	let releaseLock!: () => void;
	const currentLock = new Promise<void>(resolve => {
		releaseLock = resolve;
	});
	const nextTail = prevTail.then(() => currentLock);
	pubkyLockTails.set(pubky, nextTail);

	const run = async (): Promise<T> => {
		await prevTail;
		try {
			await waitForPendingWipes();
			activePubkyOpCount += 1;
			try {
				return await fn({
					entryEpoch,
					wasWiped: keychainWipeEpoch !== entryEpoch,
				});
			} finally {
				activePubkyOpCount -= 1;
				notifyIdleWaiters();
			}
		} finally {
			releaseLock();
			if (pubkyLockTails.get(pubky) === nextTail) {
				pubkyLockTails.delete(pubky);
			}
		}
	};

	return run();
};

/**
 * Exclusive global barrier for `wipeKeychain()`: blocks new per-pubky operations from
 * entering and drains every active per-pubky operation before unpublishing and wiping.
 */
const withGlobalWipeLock = <T>(fn: () => Promise<T>): Promise<T> => {
	pendingWipeCount += 1;
	const prevWipe = wipeLockTail;
	let releaseWipe!: () => void;
	const currentWipe = new Promise<void>(resolve => {
		releaseWipe = resolve;
	});
	wipeLockTail = prevWipe.then(() => currentWipe);

	const run = async (): Promise<T> => {
		await prevWipe;
		try {
			await waitForActivePubkyOps();
			return await fn();
		} finally {
			pendingWipeCount -= 1;
			releaseWipe();
			notifyWipeDoneWaiters();
		}
	};

	return run();
};

export const getPubkySecretKeyName = (pubky: string): string => `${PUBKY_SECRET_KEY_PREFIX}:${pubky}`;

export const getPubkyMnemonicKeyName = (pubky: string): string => `${PUBKY_MNEMONIC_KEY_PREFIX}:${pubky}`;

const getSessionSecretKey = ({ pubky, sessionId }: { pubky: string; sessionId: string }): string => {
	return `${SESSION_SECRET_KEY_PREFIX}:${pubky}:${sessionId}`;
};

const getSessionSecretKeyPrefix = (pubky: string): string => `${SESSION_SECRET_KEY_PREFIX}:${pubky}:`;

export const getKeychainAccessGroup = (scope: KeychainScope): string | undefined => {
	if (Platform.OS !== 'ios') {
		return undefined;
	}
	const prefix = getAppIdentifierPrefix();
	const suffix = scope === 'passkey' ? PASSKEY_ACCESS_GROUP_SUFFIX : PRIVATE_ACCESS_GROUP_SUFFIX;
	return `${prefix}${suffix}`;
};

// On iOS, cloudSync is deliberately omitted (never passed as false) because
// react-native-keychain's RNKeychainManager.m tests `if (options[@"cloudSync"])`,
// where Objective-C @NO is a non-nil pointer and would erroneously enable iCloud sync.
// Omitting cloudSync sets kSecAttrSynchronizable = kCFBooleanFalse.
const buildBaseOptions = (key: string, scope: KeychainScope): BaseOptions => {
	const accessGroup = getKeychainAccessGroup(scope);
	return accessGroup ? { service: key, accessGroup } : { service: key };
};

const buildSetOptions = (key: string, scope: KeychainScope): SetOptions => {
	const base = buildBaseOptions(key, scope);
	if (Platform.OS === 'ios') {
		return {
			...base,
			accessible: ACCESSIBLE_WHEN_UNLOCKED_THIS_DEVICE_ONLY,
		};
	}
	return {
		...base,
		storage: ANDROID_STORAGE_AES_GCM_NO_AUTH,
		securityLevel: ANDROID_SECURITY_LEVEL_SECURE_SOFTWARE,
	};
};

export const isKeychainLockedError = (error: unknown): boolean => {
	if (!error || typeof error !== 'object') {
		return false;
	}
	const record = error as { code?: unknown; message?: unknown };
	const code = record.code !== undefined && record.code !== null ? String(record.code) : '';
	if (LOCKED_IOS_ERROR_CODES.has(code) || code === 'E_KEYSTORE_ACCESS_ERROR') {
		return true;
	}
	const message = typeof record.message === 'string' ? record.message.toLowerCase() : '';
	return (
		message.includes('user interaction is not allowed') ||
		message.includes('user not authenticated') ||
		message.includes('device is locked') ||
		message.includes('devicelocked')
	);
};

export const parseLegacyKeychainValue = (raw: string): IKeychainData | null => {
	if (!raw) {
		return null;
	}
	if (raw.trimStart().startsWith('{')) {
		try {
			const parsed: unknown = JSON.parse(raw);
			if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
				return null;
			}
			const record = parsed as Record<string, unknown>;
			if (typeof record.secretKey !== 'string' || record.secretKey.length === 0) {
				return null;
			}
			if (record.mnemonic !== undefined && typeof record.mnemonic !== 'string') {
				return null;
			}
			return {
				secretKey: record.secretKey,
				mnemonic: record.mnemonic ?? '',
			};
		} catch {
			return null;
		}
	}
	// Pre-mnemonic installs stored the bare secret key directly under service = pubky.
	return {
		secretKey: raw,
		mnemonic: '',
	};
};

export const readKeychainEntry = async ({
	key,
	scope = 'private',
}: {
	key: string;
	scope?: KeychainScope;
}): Promise<KeychainReadOutcome> => {
	try {
		const result = await Keychain.getGenericPassword(buildBaseOptions(key, scope));
		if (!result || !result.password) {
			return { status: 'not_found' };
		}
		return { status: 'found', value: result.password };
	} catch (error) {
		return { status: 'error', locked: isKeychainLockedError(error), error };
	}
};

const writeAndVerifyKeychainValue = async ({
	key,
	value,
	scope,
}: {
	key: string;
	value: string;
	scope: KeychainScope;
}): Promise<KeychainWriteOutcome> => {
	try {
		const res = await Keychain.setGenericPassword(key, value, buildSetOptions(key, scope));
		if (!res) {
			return { status: 'error', locked: false, message: i18n.t('keychain.failedToSetValue') };
		}
	} catch (error) {
		return {
			status: 'error',
			locked: isKeychainLockedError(error),
			message: i18n.t('keychain.failedToSetValue'),
		};
	}

	const verify = await readKeychainEntry({ key, scope });
	if (verify.status === 'error') {
		return {
			status: 'error',
			locked: verify.locked,
			message: i18n.t('keychain.failedToGetValue'),
		};
	}
	if (verify.status !== 'found' || verify.value !== value) {
		return {
			status: 'error',
			locked: false,
			message: i18n.t('keychain.failedToSetValue'),
		};
	}
	return { status: 'ok' };
};

export const getKeychainValue = async ({
	key,
	scope = 'private',
}: {
	key: string;
	scope?: KeychainScope;
}): Promise<Result<string>> => {
	const outcome = await readKeychainEntry({ key, scope });
	if (outcome.status !== 'found') {
		return err(i18n.t('keychain.failedToGetValue'));
	}
	return ok(outcome.value);
};

export const setKeychainValue = async ({
	key,
	value,
	scope = 'private',
}: {
	key: string;
	value: string;
	scope?: KeychainScope;
}): Promise<Result<string>> => {
	try {
		const res = await Keychain.setGenericPassword(key, value, buildSetOptions(key, scope));
		return res ? ok(value) : err(i18n.t('keychain.failedToSetValue'));
	} catch {
		return err(i18n.t('keychain.failedToSetValue'));
	}
};

/**
 * Returns an array of all known Keychain keys.
 * @returns {Promise<string[]>}
 */
export const getAllKeychainKeys = async (): Promise<string[]> => {
	return await Keychain.getAllGenericPasswordServices();
};

// WARNING: This will wipe the specified key's value from storage
export const resetKeychainValue = async ({
	key,
	scope = 'private',
}: {
	key: string;
	scope?: KeychainScope;
}): Promise<Result<boolean>> => {
	try {
		const result = await Keychain.resetGenericPassword(buildBaseOptions(key, scope));
		return ok(result);
	} catch {
		return err(i18n.t('keychain.failedToResetValue'));
	}
};

const migratePubkyKeychainEntryOnce = async (pubky: string): Promise<PubkyMigrationResult> => {
	const legacy = await readKeychainEntry({ key: pubky, scope: 'private' });
	if (legacy.status === 'error') {
		return {
			status: 'deferred',
			locked: legacy.locked,
			message: i18n.t('keychain.failedToGetValue'),
		};
	}
	if (legacy.status === 'not_found') {
		return { status: 'already_migrated' };
	}

	const parsed = parseLegacyKeychainValue(legacy.value);
	if (!parsed) {
		return {
			status: 'failed',
			message: i18n.t('keychain.failedToGetValue'),
		};
	}

	const secretKeyName = getPubkySecretKeyName(pubky);
	const existingSecret = await readKeychainEntry({ key: secretKeyName, scope: 'passkey' });
	if (existingSecret.status === 'error') {
		return {
			status: 'deferred',
			locked: existingSecret.locked,
			message: i18n.t('keychain.failedToGetValue'),
		};
	}
	if (existingSecret.status !== 'found' || existingSecret.value !== parsed.secretKey) {
		const secretWrite = await writeAndVerifyKeychainValue({
			key: secretKeyName,
			value: parsed.secretKey,
			scope: 'passkey',
		});
		if (secretWrite.status === 'error') {
			return secretWrite.locked
				? { status: 'deferred', locked: true, message: secretWrite.message }
				: { status: 'failed', message: secretWrite.message };
		}
	}

	if (parsed.mnemonic.length > 0) {
		const mnemonicKeyName = getPubkyMnemonicKeyName(pubky);
		const existingMnemonic = await readKeychainEntry({ key: mnemonicKeyName, scope: 'private' });
		if (existingMnemonic.status === 'error') {
			return {
				status: 'deferred',
				locked: existingMnemonic.locked,
				message: i18n.t('keychain.failedToGetValue'),
			};
		}
		if (existingMnemonic.status !== 'found' || existingMnemonic.value !== parsed.mnemonic) {
			const mnemonicWrite = await writeAndVerifyKeychainValue({
				key: mnemonicKeyName,
				value: parsed.mnemonic,
				scope: 'private',
			});
			if (mnemonicWrite.status === 'error') {
				return mnemonicWrite.locked
					? { status: 'deferred', locked: true, message: mnemonicWrite.message }
					: { status: 'failed', message: mnemonicWrite.message };
			}
		}
	}

	// Only remove the legacy entry once every new split entry is written and verified by read-back.
	const cleanupRes = await resetKeychainValue({ key: pubky, scope: 'private' });
	return {
		status: 'migrated',
		data: parsed,
		legacyRemoved: cleanupRes.isOk(),
	};
};

/**
 * Safely and idempotently migrates a legacy pubky keychain entry (either bare secret key or
 * combined `{secretKey, mnemonic}` JSON) into split, device-only entries:
 * - `pubky-secret:<pubky>` in the passkey access group (secret key only)
 * - `pubky-mnemonic:<pubky>` in the app-private access group (mnemonic only, when non-empty)
 *
 * Legacy records are deleted only after the new records are written and verified by read-back.
 * Locked-device or transient errors abort without deleting the legacy record.
 */
export const migratePubkyKeychainEntry = (pubky: string): Promise<PubkyMigrationResult> => {
	const pending = inFlightPubkyMigrations.get(pubky);
	if (pending) {
		return pending;
	}
	const run = withPubkyKeychainLock(pubky, async ({ wasWiped }) => {
		if (wasWiped) {
			return {
				status: 'deferred' as const,
				locked: false,
				message: i18n.t('keychain.failedToGetValue'),
			};
		}
		return migratePubkyKeychainEntryOnce(pubky);
	}).finally(() => {
		if (inFlightPubkyMigrations.get(pubky) === run) {
			inFlightPubkyMigrations.delete(pubky);
		}
	});
	inFlightPubkyMigrations.set(pubky, run);
	return run;
};

export const migrateAllPubkyKeychainEntries = async (
	pubkys: TPubkys,
): Promise<PubkyMigrationSummary> => {
	const summary: PubkyMigrationSummary = {
		migrated: 0,
		alreadyMigrated: 0,
		deferred: 0,
		failed: 0,
	};
	const ownedPubkys = Object.entries(pubkys)
		.filter(([, data]) => !data?.sourceApp)
		.map(([pubky]) => pubky);

	const results = await Promise.all(ownedPubkys.map(pubky => migratePubkyKeychainEntry(pubky)));
	for (const result of results) {
		switch (result.status) {
			case 'migrated':
				summary.migrated += 1;
				if (!result.legacyRemoved) {
					summary.deferred += 1;
				}
				break;
			case 'already_migrated':
				summary.alreadyMigrated += 1;
				break;
			case 'deferred':
				summary.deferred += 1;
				break;
			case 'failed':
				summary.failed += 1;
				break;
		}
	}
	return summary;
};

/**
 * Stores a pubky's signing secret and optional mnemonic in separate device-only keychain entries,
 * verifying each write by read-back before cleaning up any legacy entry.
 * A save that fails keeps what was stored before and takes back what it added.
 * `isListed`: whether the user could delete the pubky first when its entries can't be read.
 * `confirm`: called once they are saved. Nothing else changes them until it is done, so it must not use them. When
 * it fails, the save does.
 */
export const savePubkySecrets = ({
	pubky,
	secretKey,
	mnemonic = '',
	isListed = true,
	confirm = async () => ok(undefined),
}: {
	pubky: string;
	secretKey: string;
	mnemonic?: string;
	isListed?: boolean;
	confirm?: () => Promise<Result<void>>;
}): Promise<Result<void>> => {
	if (!secretKey) {
		return Promise.resolve(err(i18n.t('keychain.failedToSetValue')));
	}
	inFlightPubkyMigrations.delete(pubky);
	return withPubkyKeychainLock(pubky, async ({ wasWiped }) => {
		if (wasWiped) {
			return err(i18n.t('keychain.failedToSetValue'));
		}

		const secretEntry = { key: getPubkySecretKeyName(pubky), scope: 'passkey' } as const;
		const mnemonicEntry = { key: getPubkyMnemonicKeyName(pubky), scope: 'private' } as const;
		const olderEntry = { key: pubky, scope: 'private' } as const;
		const stored = await Promise.all([secretEntry, mnemonicEntry, olderEntry].map(readKeychainEntry));
		const written = await writePubkySecrets({ pubky, secretKey, mnemonic, isListed, stored });
		let saved = written.isOk() ? await removeOlderRecord(pubky, secretKey) : written;

		const [, , older] = stored;
		if (written.isOk() && saved.isErr() && older.status !== 'not_found') {
			const left = await readKeychainEntry(olderEntry);
			const isAsBefore = left.status === 'found' && older.status === 'found' && left.value === older.value;
			// The new entries can be the only ones now that hold what was in there. They have all of it, so
			// the pubky is saved, whatever is left of the older record.
			if (!isAsBefore) saved = written;
		}
		if (saved.isOk()) {
			saved = await confirm();
			// What an older record held is only in the new entries now.
			if (saved.isOk() || older.status !== 'not_found') return saved;
		}
		const added = [secretEntry, mnemonicEntry].filter((_, index) => stored[index].status === 'not_found');
		const cleared = await Promise.all(added.map(resetKeychainValue));
		if (cleared.some(result => result.isErr())) console.error('Failed to clear a pubky that was not saved');
		return saved;
	});
};

const writePubkySecrets = async ({
	pubky,
	secretKey,
	mnemonic,
	isListed,
	stored: [storedSecret, storedMnemonic, legacy],
}: {
	pubky: string;
	secretKey: string;
	mnemonic: string;
	isListed: boolean;
	stored: KeychainReadOutcome[];
}): Promise<Result<void>> => {
	// An older record can hold the only recovery phrase, which moves to its own entry before the record
	// goes. An import without a phrase keeps the stored one: a pubky has one key, so it is still right.
	const legacyMnemonic = legacy.status === 'found' ? parseLegacyKeychainValue(legacy.value)?.mnemonic : undefined;
	const phrase = mnemonic || (legacyMnemonic ?? '');

	// On iOS a write deletes the stored entry first, so one that fails would lose it: an entry that
	// can't be read, or has the same value already, isn't written. Android replaces it in one step, so
	// there an import repairs an entry that can't be decrypted any more. On iOS it does that only for a
	// pubky Ring doesn't list, which can't be deleted first: whoever imports it has the key. An older
	// record that can't be read stays, unless the import brings the phrase that it could hold.
	const isProtected = (entry: KeychainReadOutcome): boolean =>
		entry.status === 'error' && (entry.locked || (Platform.OS === 'ios' && isListed));
	if (
		isProtected(storedSecret) ||
		(phrase.length > 0 && isProtected(storedMnemonic)) ||
		(!mnemonic && legacy.status === 'error')
	) {
		return err(i18n.t('keychain.failedToGetValue'));
	}

	if (storedSecret.status !== 'found' || storedSecret.value !== secretKey) {
		const secretWrite = await writeAndVerifyKeychainValue({
			key: getPubkySecretKeyName(pubky),
			value: secretKey,
			scope: 'passkey',
		});
		if (secretWrite.status === 'error') {
			return err(secretWrite.message);
		}
	}

	if (phrase.length > 0 && (storedMnemonic.status !== 'found' || storedMnemonic.value !== phrase)) {
		const mnemonicWrite = await writeAndVerifyKeychainValue({
			key: getPubkyMnemonicKeyName(pubky),
			value: phrase,
			scope: 'private',
		});
		if (mnemonicWrite.status === 'error') {
			return err(mnemonicWrite.message);
		}
	}
	return ok(undefined);
};

/** Removes the record an older Ring kept the key and the phrase in, once both have their own entries. */
const removeOlderRecord = async (pubky: string, secretKey: string): Promise<Result<void>> => {
	const legacyDeleteRes = await resetKeychainValue({ key: pubky, scope: 'private' });
	if (legacyDeleteRes.isErr() || !legacyDeleteRes.value) {
		const remainingLegacy = await readKeychainEntry({ key: pubky, scope: 'private' });
		if (remainingLegacy.status === 'error') {
			return err(
				legacyDeleteRes.isErr()
					? legacyDeleteRes.error
					: i18n.t('keychain.failedToResetValue'),
			);
		}
		if (remainingLegacy.status === 'found') {
			// Overwrite with a secret-only value so a failed delete cannot leave an old
			// recovery phrase behind or let later migration overwrite the split secret.
			const overwriteLegacy = await writeAndVerifyKeychainValue({
				key: pubky,
				value: secretKey,
				scope: 'private',
			});
			if (overwriteLegacy.status === 'error') {
				return err(overwriteLegacy.message);
			}
		}
	}
	return ok(undefined);
};

/**
 * Reads only the signing secret key for a Ring-owned pubky without touching its mnemonic entry.
 * Transparently migrates legacy pre-split entries on demand.
 */
export const getPubkySigningSecret = (pubky: string): Promise<Result<string>> =>
	withPubkyKeychainLock(pubky, async ({ wasWiped }) => {
		if (wasWiped) {
			return err(i18n.t('pubkyErrors.secretKeyNotFoundInKeychain'));
		}
		const secretKeyName = getPubkySecretKeyName(pubky);
		const secret = await readKeychainEntry({ key: secretKeyName, scope: 'passkey' });
		if (secret.status === 'found') {
			return ok(secret.value);
		}
		if (secret.status === 'error') {
			return err(i18n.t('keychain.failedToGetValue'));
		}

		const migration = await migratePubkyKeychainEntryOnce(pubky);
		if (migration.status === 'migrated') {
			return ok(migration.data.secretKey);
		}
		if (migration.status === 'already_migrated') {
			const retry = await readKeychainEntry({ key: secretKeyName, scope: 'passkey' });
			if (retry.status === 'found') {
				return ok(retry.value);
			}
			if (retry.status === 'error') {
				return err(i18n.t('keychain.failedToGetValue'));
			}
			return err(i18n.t('pubkyErrors.secretKeyNotFoundInKeychain'));
		}
		return err(migration.message);
	});

/**
 * Reads both the signing secret key and optional mnemonic for explicit backup/export flows.
 * Transparently finishes any pending or partial legacy migration so a mnemonic stored in an
 * intact legacy record is never missed after a mid-migration crash.
 */
export const getPubkyKeychainData = (pubky: string): Promise<Result<IKeychainData>> =>
	withPubkyKeychainLock(pubky, async ({ wasWiped }) => {
		if (wasWiped) {
			return err(i18n.t('pubkyErrors.secretKeyNotFoundInKeychain'));
		}
		const secretKeyName = getPubkySecretKeyName(pubky);
		const mnemonicKeyName = getPubkyMnemonicKeyName(pubky);

		const [secret, mnemonic] = await Promise.all([
			readKeychainEntry({ key: secretKeyName, scope: 'passkey' }),
			readKeychainEntry({ key: mnemonicKeyName, scope: 'private' }),
		]);
		if (secret.status === 'error' || mnemonic.status === 'error') {
			return err(i18n.t('keychain.failedToGetValue'));
		}
		if (secret.status === 'found' && mnemonic.status === 'found') {
			return ok({ secretKey: secret.value, mnemonic: mnemonic.value });
		}

		const migration = await migratePubkyKeychainEntryOnce(pubky);
		if (migration.status === 'migrated') {
			return ok(migration.data);
		}
		if (migration.status === 'deferred' || migration.status === 'failed') {
			return err(migration.message);
		}

		// Legacy entry is absent; re-read any missing entry once in case a concurrent migration just finished.
		let resolvedSecret = secret.status === 'found' ? secret.value : undefined;
		if (!resolvedSecret) {
			const secretRetry = await readKeychainEntry({ key: secretKeyName, scope: 'passkey' });
			if (secretRetry.status === 'error') {
				return err(i18n.t('keychain.failedToGetValue'));
			}
			if (secretRetry.status !== 'found') {
				return err(i18n.t('pubkyErrors.secretKeyNotFoundInKeychain'));
			}
			resolvedSecret = secretRetry.value;
		}

		const mnemonicRetry = await readKeychainEntry({ key: mnemonicKeyName, scope: 'private' });
		if (mnemonicRetry.status === 'error') {
			return err(i18n.t('keychain.failedToGetValue'));
		}
		return ok({
			secretKey: resolvedSecret,
			mnemonic: mnemonicRetry.status === 'found' ? mnemonicRetry.value : '',
		});
	});

/**
 * Removes all keychain entries for a pubky (split secret, split mnemonic, and any legacy record)
 * and prunes its per-identity native passkey state. It can have to wait for a save whose key is to stay,
 * so `isDue` is asked right before anything goes.
 */
export const resetPubkyKeychainData = (pubky: string, isDue = (): boolean => true): Promise<Result<boolean>> => {
	inFlightPubkyMigrations.delete(pubky);
	return withPubkyKeychainLock(pubky, async () => {
		if (!isDue()) return ok(false);
		const results = await Promise.all([
			resetKeychainValue({ key: getPubkySecretKeyName(pubky), scope: 'passkey' }),
			resetKeychainValue({ key: getPubkyMnemonicKeyName(pubky), scope: 'private' }),
			resetKeychainValue({ key: pubky, scope: 'private' }),
		]);
		await prunePasskeyIdentity(pubky);
		const error = results.find(result => result.isErr());
		return error?.isErr() ? err(error.error) : ok(true);
	});
};

export const setSessionSecret = async ({
	pubky,
	sessionId,
	sessionSecret,
}: {
	pubky: string;
	sessionId: string;
	sessionSecret: string;
}): Promise<Result<string>> => {
	return setKeychainValue({
		key: getSessionSecretKey({ pubky, sessionId }),
		value: sessionSecret,
		scope: 'private',
	});
};

export const getSessionSecret = async ({
	pubky,
	sessionId,
}: {
	pubky: string;
	sessionId: string;
}): Promise<Result<string>> => {
	return getKeychainValue({
		key: getSessionSecretKey({ pubky, sessionId }),
		scope: 'private',
	});
};

export const resetSessionSecret = async ({
	pubky,
	sessionId,
}: {
	pubky: string;
	sessionId: string;
}): Promise<Result<boolean>> => {
	return resetKeychainValue({
		key: getSessionSecretKey({ pubky, sessionId }),
		scope: 'private',
	});
};

/** The IDs of every session whose secret is stored for `pubky`, or `undefined` when that can't be read. */
export const listStoredSessionIds = async (pubky: string): Promise<string[] | undefined> => {
	const prefix = getSessionSecretKeyPrefix(pubky);
	const keys = await getAllKeychainKeys().catch(() => undefined);
	return keys && [...new Set(keys)].filter(key => key.startsWith(prefix)).map(key => key.slice(prefix.length));
};

export const resetPubkySessionSecrets = async ({
	pubky,
	keepSessionIds = [],
}: {
	pubky: string;
	keepSessionIds?: string[];
}): Promise<Result<boolean>> => {
	try {
		const sessionSecretKeyPrefix = getSessionSecretKeyPrefix(pubky);
		const keepKeys = new Set(keepSessionIds.map(sessionId => getSessionSecretKey({ pubky, sessionId })));
		const allServices = [...new Set(await getAllKeychainKeys())];
		const sessionSecretKeys = allServices.filter(
			key => key.startsWith(sessionSecretKeyPrefix) && !keepKeys.has(key),
		);
		const results = await Promise.all(
			sessionSecretKeys.map(key => resetKeychainValue({ key, scope: 'private' })),
		);
		const error = results.find(result => result.isErr());

		return error?.isErr() ? err(error.error) : ok(true);
	} catch {
		return err(i18n.t('keychain.failedToResetValue'));
	}
};

/**
 * Wipes all known device keychain data across both private and passkey access groups,
 * draining any in-flight per-pubky operations first and clearing per-identity native passkey state.
 * The shared service is owned by every app that publishes to it, so only this app's records are removed.
 * They are removed first, so a failure leaves everything in place and the wipe can be retried.
 * @returns {Promise<Result<void>>}
 */
export const wipeKeychain = (): Promise<Result<void>> =>
	withGlobalWipeLock(async () => {
		const unpublishRes = await unpublishAllOwnedPubkys();
		if (unpublishRes.isErr()) {
			return unpublishRes;
		}
		keychainWipeEpoch += 1;
		inFlightPubkyMigrations.clear();
		const allServices = [...new Set(await getAllKeychainKeys())];
		const results = await Promise.all(
			allServices
				.filter(key => key !== SHARED_PUBKY_SERVICE)
				.flatMap(key => {
					if (key.startsWith(`${PUBKY_SECRET_KEY_PREFIX}:`)) {
						return [resetKeychainValue({ key, scope: 'passkey' })];
					}
					if (key === CEREMONY_KEY_SERVICE) {
						return [
							resetKeychainValue({ key, scope: 'passkey' }),
							resetKeychainValue({ key, scope: 'private' }),
						];
					}
					return [resetKeychainValue({ key, scope: 'private' })];
				}),
		);
		await clearPasskeyState();
		const error = results.find(result => result.isErr());
		return error?.isErr() ? err(error.error) : ok(undefined);
	});
