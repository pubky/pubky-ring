import * as RNFS from '@dr.pogodin/react-native-fs';
import { Platform } from 'react-native';
import { err, ok, Result } from '@synonymdev/result';
import i18n from '../i18n';
import {
	dispatchAppEnrolled,
	dispatchApproveRequest,
	dispatchPending,
	dispatchRefusal,
	dispatchResume,
	dispatchReviewRequest,
	dispatchRevokeApp,
	generateSecretKey,
	isDispatchEnrollmentUrl,
	type DispatchEnrollmentReview,
} from '@synonymdev/react-native-pubky';
import { readKeychainEntry, setKeychainValue } from './keychain.ts';
import { toZ32Pubky } from './expectedSigner.ts';

export { isDispatchEnrollmentUrl };
export type { DispatchEnrollmentReview };

/**
 * A Dispatch call's error in the user's language: a known refusal, or an approval kept to
 * finish later; anything else as it came.
 */
export const dispatchErrorMessage = (error: Error): string => {
	const refusal = dispatchRefusal(error);
	if (refusal) return i18n.t(`auth.dispatchRefused.${refusal}`, { defaultValue: error.message });
	const pending = dispatchPending(error);
	if (pending) return i18n.t(`auth.dispatchPending.${pending}`, { defaultValue: error.message });
	return error.message;
};

// The Dispatch signer keeps its records in an encrypted store on this device. Its key lives in
// device-only keychain storage, so the store is useless anywhere else: keep both out of backups
// (Android backups are off; the native module excludes the iOS folder).
const STORE_KEY_NAME = 'dispatch-signer-store-key';

const storeDir = (): string =>
	Platform.OS === 'ios'
		? `${RNFS.LibraryDirectoryPath}/Application Support/dispatch-signer`
		: `${RNFS.DocumentDirectoryPath}/dispatch-signer`;

export type DispatchStore = { dir: string; key: string };
type Store = DispatchStore;

// `undefined` when no key is saved and `create` is off.
const loadStore = async (create: boolean): Promise<Result<Store | undefined>> => {
	const dir = storeDir();
	const saved = await readKeychainEntry({ key: STORE_KEY_NAME });
	if (saved.status === 'found') return ok({ dir, key: saved.value });
	if (saved.status === 'error') return err(i18n.t('keychain.failedToGetValue'));
	// Records kept without their key (a keychain that lost it) may still hold approvals,
	// enrollments and revocations: never read them as none, nor start afresh over them.
	try {
		if (await RNFS.exists(dir)) return err(i18n.t('auth.dispatchStoreKeyMissing'));
	} catch (e) {
		return err(e instanceof Error ? e.message : String(e));
	}
	if (!create) return ok(undefined);
	const random = await generateSecretKey();
	if (random.isErr()) return err(random.error);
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

/**
 * What approving a Dispatch enrollment request grants. Needs no secret key, and makes no store
 * key: a device that never approved one reviews with none.
 */
export const reviewDispatchEnrollment = async (
	authUrl: string,
	pubky: string,
): Promise<Result<DispatchEnrollmentReview>> => {
	const store = await getStore(false);
	if (store.isErr()) return err(store.error);
	return dispatchReviewRequest(authUrl, toZ32Pubky(pubky), storeDir(), store.value?.key ?? '');
};

/** Delete the signer's records, with Ring's wipe: their key goes with the keychain. */
export const wipeDispatchStore = async (): Promise<Result<void>> => {
	try {
		const dir = storeDir();
		if (await RNFS.exists(dir)) await RNFS.unlink(dir);
		return ok(undefined);
	} catch (e) {
		return err(e instanceof Error ? e.message : String(e));
	}
};

/** The signer's store, made on the first approval. Open it before the approval starts. */
export const openDispatchStore = (): Promise<Result<DispatchStore>> => requireStore();

/**
 * Enroll the identity if needed, approve the app, hand it the approval, then grant its access.
 * One native call that can't be stopped: only its result settles the request. `review` is the
 * review the user confirmed: native refuses a renewal or a Dispatch it didn't show.
 */
export const approveDispatchEnrollment = async (
	authUrl: string,
	secretKey: string,
	store: DispatchStore,
	review: DispatchEnrollmentReview,
): Promise<Result<string>> => {
	const res = await dispatchApproveRequest(authUrl, secretKey, store.dir, store.key, review);
	return res.isErr() ? err(dispatchErrorMessage(res.error)) : ok('success');
};

/** Whether an approval on this device enrolled the app `clientId` for `pubky`. */
export const isDispatchAppEnrolled = async (clientId: string, pubky: string): Promise<Result<boolean>> => {
	const store = await getStore(false);
	if (store.isErr()) return err(store.error);
	if (!store.value) return ok(false);
	return dispatchAppEnrolled(clientId, toZ32Pubky(pubky), store.value.dir, store.value.key);
};

/** Revoke at the Dispatch the enrollments an approval on this device gave the app `clientId`. */
export const revokeDispatchApp = async (clientId: string, secretKey: string): Promise<Result<boolean>> => {
	const store = await getStore(false);
	if (store.isErr()) return err(store.error);
	if (!store.value) return ok(false);
	return dispatchRevokeApp(clientId, secretKey, store.value.dir, store.value.key);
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
