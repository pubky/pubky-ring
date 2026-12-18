import * as RNFS from '@dr.pogodin/react-native-fs';
import { Platform } from 'react-native';
import { err, ok, Result } from '@synonymdev/result';
import i18n from '../i18n';
import {
	dispatchApproveRequest,
	dispatchResume,
	dispatchReviewRequest,
	generateSecretKey,
	type DispatchEnrollmentReview,
} from '@synonymdev/react-native-pubky';
import { readKeychainEntry, setKeychainValue } from './keychain.ts';
import { toZ32Pubky } from './expectedSigner.ts';

export type { DispatchEnrollmentReview };

/** Whether a Pubky Auth URL asks to enroll an app in Pubky Dispatch (Paykit, from Bitkit). */
export const isDispatchEnrollmentUrl = (authUrl: string): boolean => {
	const [beforeFragment = ''] = authUrl.split('#');
	return authUrl.startsWith('pubkyauth:') && /[?&]x-pubky-dispatch-request=/.test(beforeFragment);
};

// The Dispatch signer keeps its records in an encrypted store on this device. Its key lives in
// device-only keychain storage, so the store is useless anywhere else: keep both out of backups
// (Android backups are off; the native module excludes the iOS folder).
const STORE_KEY_NAME = 'dispatch-signer-store-key';

const storeDir = (): string =>
	Platform.OS === 'ios'
		? `${RNFS.LibraryDirectoryPath}/Application Support/dispatch-signer`
		: `${RNFS.DocumentDirectoryPath}/dispatch-signer`;

type Store = { dir: string; key: string };

// `undefined` when no key is saved and `create` is off.
const loadStore = async (create: boolean): Promise<Result<Store | undefined>> => {
	const dir = storeDir();
	const saved = await readKeychainEntry({ key: STORE_KEY_NAME });
	if (saved.status === 'found') return ok({ dir, key: saved.value });
	if (saved.status === 'error') return err(i18n.t('keychain.failedToGetValue'));
	if (!create) return ok(undefined);
	// A new key can't open records kept under an earlier one (a wiped keychain): start afresh.
	const random = await generateSecretKey();
	if (random.isErr()) return err(random.error);
	try {
		if (await RNFS.exists(dir)) await RNFS.unlink(dir);
	} catch (e) {
		return err(e instanceof Error ? e.message : String(e));
	}
	const stored = await setKeychainValue({ key: STORE_KEY_NAME, value: random.value.secret_key });
	if (stored.isErr()) return err(stored.error);
	return ok({ dir, key: random.value.secret_key });
};

// One load at a time, so two first calls can't each make a key.
let queue: Promise<unknown> = Promise.resolve();
const getStore = (create = true): Promise<Result<Store | undefined>> => {
	const next = queue.then(() => loadStore(create));
	queue = next.catch(() => undefined);
	return next;
};

const requireStore = async (): Promise<Result<Store>> => {
	const store = await getStore();
	if (store.isErr()) return err(store.error);
	return store.value ? ok(store.value) : err(i18n.t('keychain.failedToGetValue'));
};

/** What approving a Dispatch enrollment request grants. Needs no secret key. */
export const reviewDispatchEnrollment = async (
	authUrl: string,
	pubky: string,
): Promise<Result<DispatchEnrollmentReview>> => {
	const store = await requireStore();
	if (store.isErr()) return err(store.error);
	return dispatchReviewRequest(authUrl, toZ32Pubky(pubky), store.value.dir, store.value.key);
};

/** Enroll the identity if needed, approve the app, hand it the approval, then grant its access. */
export const approveDispatchEnrollment = async (authUrl: string, secretKey: string): Promise<Result<string>> => {
	const store = await requireStore();
	if (store.isErr()) return err(store.error);
	const res = await dispatchApproveRequest(authUrl, secretKey, store.value.dir, store.value.key);
	return res.isErr() ? err(res.error) : ok('success');
};

/**
 * Finish approvals an earlier failure interrupted, and run the signer's periodic work. Does
 * nothing on a device that never approved a Dispatch enrollment.
 */
export const resumeDispatch = async (secretKey: string): Promise<Result<number>> => {
	const store = await getStore(false);
	if (store.isErr()) return err(store.error);
	if (!store.value) return ok(0);
	return dispatchResume(secretKey, store.value.dir, store.value.key);
};
