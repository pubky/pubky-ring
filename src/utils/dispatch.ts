import * as RNFS from '@dr.pogodin/react-native-fs';
import { Platform } from 'react-native';
import { err, ok, Result } from '@synonymdev/result';
import i18n from '../i18n';
import {
	dispatchAppEnrolled,
	dispatchApproveRequest,
	dispatchEnrolledApps,
	dispatchInstallId,
	dispatchLabelHolder,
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
import { escapeGrantText } from './sessionDisplay.ts';
import { getPubkyDataFromStore } from './store-helpers.ts';

export { isDispatchEnrollmentUrl };
export type { DispatchEnrollmentReview };

/** Why an enrollment didn't go through: `code` for the app that asked, the message for the user. */
export class DispatchError extends Error {
	constructor(
		readonly code: string,
		message: string,
	) {
		super(message);
	}
}

/**
 * A native error in the user's language, with its code. Only a refusal the user can do something
 * about has its own text, and native details stay off the screen.
 */
const dispatchError = (error: Error): Error => {
	const refusal = dispatchRefusal(error);
	if (refusal === 'label-taken') {
		const app = dispatchLabelHolder(error);
		return new DispatchError(
			`dispatch-refused/${refusal}`,
			app
				? i18n.t('auth.dispatchRefused.label-taken', { app: escapeGrantText(app) })
				: i18n.t('auth.dispatchRefused.label-taken-unknown'),
		);
	}
	if (refusal) {
		const known =
			refusal === 'other-pubky' || refusal === 'first-account-present' || refusal === 'other-signer'
				? refusal
				: 'any';
		return new DispatchError(`dispatch-refused/${refusal}`, i18n.t(`auth.dispatchRefused.${known}`));
	}
	const pending = dispatchPending(error);
	if (pending)
		return new DispatchError(`dispatch-pending/${pending}`, i18n.t(`auth.dispatchPending.${pending}`));
	return new Error(i18n.t('auth.dispatchRefused.any'));
};

/**
 * The refusal for an identity another app manages: that app signs for it at the Dispatch, and an
 * identity has one signer.
 */
export const refuseManagedPubky = (pubky: string): DispatchError | undefined =>
	getPubkyDataFromStore(pubky)?.sourceApp
		? new DispatchError('dispatch-refused/managed-by-app', i18n.t('auth.dispatchRefused.managed-by-app'))
		: undefined;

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

const asText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const wipedDir = (): string => `${storeDir()}.wiped`;

/**
 * Settle records a wipe set aside and didn't finish with. With their key still saved (the wipe
 * failed and couldn't put them back) they go back in place, unless records are there again.
 * Without it they are useless and go.
 */
const settleWiped = async (keySaved: boolean): Promise<void> => {
	const aside = wipedDir();
	if (!(await RNFS.exists(aside))) return;
	if (keySaved && !(await RNFS.exists(storeDir()))) await RNFS.moveFile(aside, storeDir());
	else await RNFS.unlink(aside);
};

// `undefined` when no key is saved and `create` is off.
const loadStore = async (create: boolean): Promise<Result<Store | undefined>> => {
	const dir = storeDir();
	const saved = await readKeychainEntry({ key: STORE_KEY_NAME });
	if (saved.status === 'error') return err(i18n.t('keychain.failedToGetValue'));
	// Records a wipe set aside: back in place while their key is, deleted once it is gone.
	try {
		await settleWiped(saved.status === 'found');
	} catch {
		return err(i18n.t('auth.dispatchRefused.any'));
	}
	if (saved.status === 'found') return ok({ dir, key: saved.value });
	// Records kept without their key (a keychain that lost it) may still hold approvals,
	// enrollments and revocations: never read them as none, nor start afresh over them.
	try {
		if (await RNFS.exists(dir)) return err(i18n.t('auth.dispatchRefused.any'));
	} catch {
		return err(i18n.t('auth.dispatchRefused.any'));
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

// Native calls using the records. A wipe waits for them: one still running would write them back.
const running = new Set<Promise<unknown>>();
const track = <T>(call: Promise<T>): Promise<T> => {
	const settled: Promise<unknown> = call.then(
		() => running.delete(settled),
		() => running.delete(settled),
	);
	running.add(settled);
	return call;
};

const requireStore = async (): Promise<Result<Store>> => {
	const store = await getStore();
	if (store.isErr()) return err(store.error);
	return store.value ? ok(store.value) : err(i18n.t('keychain.failedToGetValue'));
};

/**
 * Keep this install's signer ID for `pubky` apart from the signer's records: when they are lost, an
 * identity whose Dispatch names this ID was managed by this Ring. Tried again at the next resume.
 */
const rememberInstallId = async (pubky: string, secretKey: string, store: Store): Promise<void> => {
	const key = `dispatch-install-id:${toZ32Pubky(pubky)}`;
	const id = await dispatchInstallId(secretKey, store.dir, store.key);
	if (id.isErr() || !id.value) return;
	const saved = await readKeychainEntry({ key });
	if (saved.status === 'found' && saved.value === id.value) return;
	await setKeychainValue({ key, value: id.value });
};

/** Run a call that signs for `pubky`, then keep the signer ID it may have made. */
const signing = <T>(call: () => Promise<T>, pubky: string, secretKey: string, store: Store): Promise<T> =>
	track(
		(async (): Promise<T> => {
			const result = await call();
			await rememberInstallId(pubky, secretKey, store).catch(() => undefined);
			return result;
		})(),
	);

/**
 * What approving a Dispatch enrollment request grants. Needs no secret key, and makes no store
 * key: a device that never approved one reviews with none.
 */
export const reviewDispatchEnrollment = async (
	authUrl: string,
	pubky: string,
): Promise<Result<DispatchEnrollmentReview>> => {
	const managed = refuseManagedPubky(pubky);
	if (managed) return err(managed);
	const store = await getStore(false);
	if (store.isErr()) return err(store.error);
	const res = await track(
		dispatchReviewRequest(authUrl, toZ32Pubky(pubky), storeDir(), store.value?.key ?? ''),
	);
	return res.isErr() ? err(dispatchError(res.error)) : res;
};

/**
 * Which step of a wipe failed. `records`: nothing was wiped. `keys`: some keys may be gone; the
 * records stay unless their key went too.
 */
export type WipeStage = 'records' | 'keys';
export const wipeStage = (error: Error): WipeStage | undefined => (error as { stage?: WipeStage }).stage;

/**
 * Wipe the signer's records together with the keys `wipeKeys` deletes: they are moved aside
 * first, put back if `wipeKeys` fails, and deleted once it succeeded, so the records and their
 * key never part. The error's `wipeStage` says which step failed. `onWait` is called if a request
 * under way has to finish first.
 */
export const wipeDispatchStore = (
	wipeKeys: () => Promise<Result<unknown>>,
	onWait?: () => void,
): Promise<Result<void>> => {
	const failed = (stage: WipeStage, e: unknown): Result<void> =>
		err(Object.assign(new Error(asText(e)), { stage }));
	// In the store's queue: no load, approval or other wipe touches the records meanwhile.
	const next = queue.then(async (): Promise<Result<void>> => {
		const dir = storeDir();
		const aside = wipedDir();
		let moved = false;
		let keyBefore: boolean;
		try {
			const saved = await readKeychainEntry({ key: STORE_KEY_NAME });
			if (saved.status === 'error') return failed('records', i18n.t('keychain.failedToGetValue'));
			keyBefore = saved.status === 'found';
			// What an earlier wipe left aside is settled first, by whether its key is saved.
			await settleWiped(keyBefore);
			// Records already without their key stay in place until the keys are gone: set aside,
			// a later load could only delete them.
			if (running.size) onWait?.();
			await Promise.all(running);
			if (keyBefore && (await RNFS.exists(dir))) {
				await RNFS.moveFile(dir, aside);
				moved = true;
			}
		} catch (e) {
			return failed('records', e);
		}
		const wiped = await Promise.resolve()
			.then(wipeKeys)
			.catch((e: unknown) => err<unknown>(asText(e)));
		if (wiped.isErr()) {
			// The records go back as they were, unless this partial wipe took their key: records kept
			// without a key before the wipe stay kept. Left aside if this fails too, for the next load.
			if (moved) {
				const saved = await readKeychainEntry({ key: STORE_KEY_NAME }).catch(() => undefined);
				if (saved && saved.status !== 'error') {
					const keyTaken = saved.status === 'not_found';
					await (keyTaken ? RNFS.unlink(aside) : RNFS.moveFile(aside, dir)).catch(() => undefined);
				}
			}
			return failed('keys', wiped.error);
		}
		// Records whose key is gone are useless. Set aside first, so a delete that fails here is
		// retried at the next load.
		if (!moved && (await RNFS.exists(dir).catch(() => false))) {
			moved = await RNFS.moveFile(dir, aside).then(
				() => true,
				() => false,
			);
		}
		await RNFS.unlink(moved ? aside : dir).catch(() => undefined);
		return ok(undefined);
	});
	queue = next.catch(() => undefined);
	return next;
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
	pubky: string,
	secretKey: string,
	store: DispatchStore,
	review: DispatchEnrollmentReview,
): Promise<Result<string>> => {
	const res = await signing(
		() => dispatchApproveRequest(authUrl, secretKey, store.dir, store.key, review),
		pubky,
		secretKey,
		store,
	);
	return res.isErr() ? err(dispatchError(res.error)) : ok('success');
};

/** Whether an approval on this device enrolled the app `clientId` for `pubky`. */
export const isDispatchAppEnrolled = async (clientId: string, pubky: string): Promise<Result<boolean>> => {
	const store = await getStore(false);
	if (store.isErr()) return err(store.error);
	if (!store.value) return ok(false);
	return track(dispatchAppEnrolled(clientId, toZ32Pubky(pubky), store.value.dir, store.value.key));
};

/** The client IDs of the apps approvals on this device enrolled for `pubky`, used or not. */
export const enrolledDispatchApps = async (pubky: string): Promise<Result<string[]>> => {
	const store = await getStore(false);
	if (store.isErr()) return err(store.error);
	if (!store.value) return ok([]);
	return track(dispatchEnrolledApps(toZ32Pubky(pubky), store.value.dir, store.value.key));
};

/** Revoke at the Dispatch the enrollments an approval on this device gave the app `clientId`. */
export const revokeDispatchApp = async (clientId: string, secretKey: string): Promise<Result<boolean>> => {
	const store = await getStore(false);
	if (store.isErr()) return err(store.error);
	if (!store.value) return ok(false);
	const revoked = await track(dispatchRevokeApp(clientId, secretKey, store.value.dir, store.value.key));
	// Kept: its App IDs are never approved again and the next resume finishes it, so the app's
	// Homeserver access goes now.
	if (revoked.isErr() && dispatchPending(revoked.error)) return ok(true);
	return revoked;
};

/**
 * Finish approvals an earlier failure interrupted, and run the signer's periodic work. Does
 * nothing on a device that never approved a Dispatch enrollment, nor for an identity another app
 * manages.
 */
export const resumeDispatch = async (pubky: string, secretKey: string): Promise<Result<number>> => {
	if (refuseManagedPubky(pubky)) return ok(0);
	const store = await getStore(false);
	if (store.isErr()) return err(store.error);
	if (!store.value) return ok(0);
	const { dir, key } = store.value;
	return signing(() => dispatchResume(secretKey, dir, key), pubky, secretKey, store.value);
};
