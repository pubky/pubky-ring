import * as RNFS from '@dr.pogodin/react-native-fs';
import { Platform } from 'react-native';
import { err, ok, Result } from '@synonymdev/result';
import i18n from '../i18n';
import {
	dispatchApproveRequest,
	dispatchResume,
	dispatchReviewRequest,
	generateSecretKey,
	isDispatchEnrollmentUrl,
	type DispatchEnrollmentReview,
} from '@synonymdev/react-native-pubky';
import { readKeychainEntry, setKeychainValue } from './keychain.ts';

export { isDispatchEnrollmentUrl };
export type { DispatchEnrollmentReview };

// The Dispatch signer keeps its records in an encrypted store on this device. Its key lives in
// device-only keychain storage, so the store is useless anywhere else: keep both out of backups
// (Android backups are off; the native module excludes the iOS folder).
const STORE_KEY_NAME = 'dispatch-signer-store-key';

const storeDir = (): string =>
	Platform.OS === 'ios'
		? `${RNFS.LibraryDirectoryPath}/Application Support/dispatch-signer`
		: `${RNFS.DocumentDirectoryPath}/dispatch-signer`;

type Store = { dir: string; key: string };

const loadStore = async (): Promise<Result<Store>> => {
	const dir = storeDir();
	const saved = await readKeychainEntry({ key: STORE_KEY_NAME });
	if (saved.status === 'found') return ok({ dir, key: saved.value });
	if (saved.status === 'error') return err(i18n.t('keychain.failedToGetValue'));
	// A new key can't open records kept under an earlier one (a wiped keychain): start afresh.
	const random = await generateSecretKey();
	if (random.isErr()) return err(random.error);
	if (await RNFS.exists(dir)) await RNFS.unlink(dir);
	const stored = await setKeychainValue({ key: STORE_KEY_NAME, value: random.value.secret_key });
	if (stored.isErr()) return err(stored.error);
	return ok({ dir, key: random.value.secret_key });
};

// One load at a time, so two first calls can't each make a key.
let loading: Promise<Result<Store>> | undefined;
const getStore = (): Promise<Result<Store>> => {
	loading ??= loadStore().finally(() => {
		loading = undefined;
	});
	return loading;
};

/** What approving a Dispatch enrollment request grants. Needs no secret key. */
export const reviewDispatchEnrollment = async (
	authUrl: string,
	pubky: string,
): Promise<Result<DispatchEnrollmentReview>> => {
	const store = await getStore();
	if (store.isErr()) return err(store.error);
	return dispatchReviewRequest(authUrl, pubky, store.value.dir, store.value.key);
};

/** Enroll the identity if needed, approve the app, hand it the approval, then grant its access. */
export const approveDispatchEnrollment = async (authUrl: string, secretKey: string): Promise<Result<string>> => {
	const store = await getStore();
	if (store.isErr()) return err(store.error);
	const res = await dispatchApproveRequest(authUrl, secretKey, store.value.dir, store.value.key);
	return res.isErr() ? err(res.error) : ok('success');
};

/** Finish approvals an earlier failure interrupted, and run the signer's periodic work. */
export const resumeDispatch = async (secretKey: string): Promise<Result<number>> => {
	const store = await getStore();
	if (store.isErr()) return err(store.error);
	return dispatchResume(secretKey, store.value.dir, store.value.key);
};
