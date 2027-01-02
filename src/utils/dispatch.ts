import * as RNFS from '@dr.pogodin/react-native-fs';
import { AppState, Platform } from 'react-native';
import { err, ok, Result } from '@synonymdev/result';
import i18n from '../i18n';
import {
	dispatchAppEnrolled,
	dispatchApproveRequest,
	dispatchEnrolledApps,
	dispatchInstallId,
	dispatchLabelHolder,
	dispatchNameApp,
	dispatchPending,
	dispatchRefusal,
	dispatchRestore,
	dispatchResume,
	dispatchReviewRequest,
	dispatchRevokeApp,
	dispatchTakeOverSigning,
	generateSecretKey,
	isDispatchEnrollmentUrl,
	type DispatchEnrollmentReview,
	type DispatchResumed,
} from '@synonymdev/react-native-pubky';
import { isConsentSheetInFront } from './consentSheet.ts';
import { LONG_TOAST_MS, SIGNER_CLIENT_ID } from './constants.ts';
import { readKeychainEntry, setKeychainValue } from './keychain.ts';
import { readDispatchRecord, toZ32AppId } from './dispatchRecord.ts';
import { toZ32Pubky } from './expectedSigner.ts';
import { enqueue, type PubkyQueue } from './pubkyQueue.ts';
import { dispatchAppOwner, grantedDispatchApps, isDirect } from './grantOrder.ts';
import { listAuthorizedGrants } from './pubky.ts';
import { escapeGrantText } from './sessionDisplay.ts';
import { getPubkyDisplayName } from './pubkyNames.ts';
import { listBitkitApps, listBitkitSignerIds } from './sharedPubky.ts';
import { flushStore, getDispatch, getPubkyDataFromStore, setPubkyDataInStore } from './store-helpers.ts';
import { showToast, shownToasts, type TwoLineToastOptions } from './toast.ts';
import type { DispatchNotice, GrantInfo, ISetPubkyData, RevokedApp } from '../types/pubky.ts';

export { isDispatchEnrollmentUrl };
export type { DispatchEnrollmentReview };

/**
 * Why an enrollment didn't go through: the message for the user, `code` and `appMessage` for the app
 * that asked.
 */
export class DispatchError extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly appMessage: string = message,
	) {
		super(message);
	}
}

// Another app or phone signs for the pubky. The user can have this Ring manage it instead.
const OTHER_SIGNER: string[] = ['other-signer', 'first-account-present', 'first-enrollment-changed'];

/** The refusal in what native says, or in what Ring made of it. */
const refusalIn = (error: Error): string =>
	dispatchRefusal(error instanceof DispatchError ? `${error.code}: ` : error) ?? '';

/** Whether a call failed with `error` because another app or phone signs for the pubky. */
export const isSignedElsewhere = (error: Error): boolean => OTHER_SIGNER.includes(refusalIn(error));

/** Whether a call failed because the Dispatch lost the pubky's account for good. */
const isAccountLost = (error: Error): boolean => refusalIn(error) === 'account-lost';

/** Whether the signer can't go on until the user has this device set up again. */
const isRestoreRefused = (error: Error): boolean => refusalIn(error) === 'restore';

const LONG_REFUSALS = [...OTHER_SIGNER, 'label-taken', 'account-lost', 'restore'].map(
	code => `dispatch-refused/${code}`,
);
/** Whether `error` is a refusal with a long text: it names what the user has to tap in Ring first. */
export const isLongRefusal = (error?: Error): error is DispatchError =>
	error instanceof DispatchError && LONG_REFUSALS.includes(error.code);

/** How long a toast with the message of `error` stays: longer for the refusals with a long text. */
export const toastTime = (error?: Error): { durationMs?: number } =>
	isLongRefusal(error) ? { durationMs: LONG_TOAST_MS } : {};

/** How the signer refuses what is no longer as the review showed it: the user can approve it anew. */
export const OUTDATED_REVIEW = ['dispatch-refused/request', 'dispatch-refused/origin'];

/** Whether a newer version wrote the records that signing needs. Only an update of Ring helps then. */
export const isRingOutdated = (error: Error): boolean => refusalIn(error) === 'update-required';

/** Whether a call failed because this phone's clock is wrong, which only the user can correct. */
export const isClockOff = (error: Error): boolean => dispatchPending(error) === 'clock';

/** Whether another try fails with `error`, too, until the user does something about it. */
const isUpToUser = (error: Error): boolean =>
	isSignedElsewhere(error) || isRingOutdated(error) || isClockOff(error);

const UNNAMED_APP = 'dispatch-app:';
/**
 * Whether native names a connected app only by its ID at the Dispatch, which says nothing to the user:
 * after a restore or a take-over it doesn't know the client ID of an app without a Homeserver grant.
 */
const isUnnamedApp = (clientId: string): boolean => clientId.startsWith(UNNAMED_APP);

/**
 * Whether an app can't sign in as `clientId`: Authorized Apps would leave it out as one of Ring's own
 * sign-ins, or show it in place of an app that native names only by its ID.
 */
export const isReservedClientId = (clientId: string): boolean =>
	clientId === SIGNER_CLIENT_ID || isUnnamedApp(clientId);

/**
 * A native error in the user's language, with its code. Only a refusal the user can do something
 * about has its own text, and native details stay off the screen.
 */
const dispatchError = (error: Error): Error => {
	const refusal = dispatchRefusal(error);
	if (refusal === 'label-taken') {
		const holder = dispatchLabelHolder(error);
		const app = holder && !isUnnamedApp(holder) ? holder : undefined;
		const unnamed = i18n.t('auth.dispatchRefused.label-taken-unknown');
		return new DispatchError(
			`dispatch-refused/${refusal}`,
			app ? i18n.t('auth.dispatchRefused.label-taken', { app: escapeGrantText(app) }) : unnamed,
			// Which apps the user connected is not for the one that asks.
			unnamed,
		);
	}
	if (refusal) {
		const known = OTHER_SIGNER.includes(refusal)
			? 'other-signer'
			: refusal === 'other-pubky' ||
				  refusal === 'update-required' ||
				  refusal === 'account-lost' ||
				  refusal === 'restore'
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

/**
 * Why nothing here signs for `pubky`, if so: it was deleted or wiped, or its key is another app's. That app signs
 * for it until Ring has the key itself.
 */
const refuseSigning = (pubky: string): Error | undefined =>
	getPubkyDataFromStore(pubky) ? refuseManagedPubky(pubky) : new Error(i18n.t('auth.dispatchRefused.any'));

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

// The key of the records a wipe is taking away or took. A call that opened them before must not start: it
// would make new ones, which nothing can read once their key is gone.
let wipedKey: string | undefined;

// `undefined` when no key is saved. Makes one only for `createFor`, a pubky not deleted or wiped by then.
const loadStore = async (createFor: string | false): Promise<Result<Store | undefined>> => {
	const dir = storeDir();
	const saved = await readKeychainEntry({ key: STORE_KEY_NAME });
	if (saved.status === 'error') return err(i18n.t('keychain.failedToGetValue'));
	// Records a wipe set aside: back in place while their key is, deleted once it is gone.
	try {
		await settleWiped(saved.status === 'found');
	} catch {
		return err(i18n.t('auth.dispatchRefused.any'));
	}
	if (saved.status === 'found') {
		// Still saved after a wipe, and no load runs during one: that wipe failed.
		if (saved.value === wipedKey) wipedKey = undefined;
		return ok({ dir, key: saved.value });
	}
	// Records kept without their key (a keychain that lost it) may still hold approvals,
	// enrollments and revocations: never read them as none, nor start afresh over them.
	try {
		if (await RNFS.exists(dir)) return err(i18n.t('auth.dispatchRefused.any'));
	} catch {
		return err(i18n.t('auth.dispatchRefused.any'));
	}
	if (!createFor || !getPubkyDataFromStore(createFor)) return ok(undefined);
	const random = await generateSecretKey();
	if (random.isErr()) return err(random.error);
	const stored = await setKeychainValue({ key: STORE_KEY_NAME, value: random.value.secret_key });
	if (stored.isErr()) return err(stored.error);
	return ok({ dir, key: random.value.secret_key });
};

// One load at a time, so two first calls can't each make a key.
let queue: Promise<unknown> = Promise.resolve();
const getStore = (createFor: string | false): Promise<Result<Store | undefined>> => {
	const next = queue.then(() => loadStore(createFor));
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

// Native calls that sign for a pubky, one at a time: a second one would be refused.
const signerCalls: PubkyQueue = new Map();
// How many there were for each pubky.
const signerTurns = new Map<string, number>();
// Who is told when they are done, for each pubky.
const turnWatchers = new Map<() => void, string>();
const inTurn = <T>(pubky: string, call: () => Promise<T>): Promise<T> => {
	signerTurns.set(pubky, (signerTurns.get(pubky) ?? 0) + 1);
	const next = track(enqueue(signerCalls, pubky, call));
	signerCalls.get(pubky)?.then(() => {
		if (signerCalls.has(pubky)) return;
		for (const [onFree, watched] of turnWatchers) if (watched === pubky) onFree();
	});
	return next;
};

/** Whether a call that signs for `pubky` is under way or waits for its turn. */
export const isSignerBusy = (pubky: string): boolean => signerCalls.has(pubky);

/**
 * Count `call`, which started without waiting for its turn, so that what comes after waits for it.
 * For a revocation: native records it before it needs the signer.
 */
const holdTurn = <T>(pubky: string, call: Promise<T>): Promise<T> => {
	inTurn(pubky, () => call).catch(() => undefined);
	return call;
};

// When the last run ended that went through, or found the account lost, for each pubky.
const resumedAt = new Map<string, number>();

/** The approvals of an app that run now, by `revocationKey`, with what was noted of it before them. */
const runningApprovals = new Map<string, { noted?: RevokedApp; running: number; isAnyGiven: boolean }>();

const requireStore = async (pubky: string): Promise<Result<Store>> => {
	const store = await getStore(pubky);
	if (store.isErr()) return err(store.error);
	return store.value ? ok(store.value) : err(i18n.t('keychain.failedToGetValue'));
};

const installIdKey = (pubky: string): string => `dispatch-install-id:${toZ32Pubky(pubky)}`;

// Who is told when a signer ID was saved, which can change the answer of `isManagedHere`.
const installIdWatchers = new Set<() => void>();

/** Calls `onSaved` each time a new signer ID was saved. Returns how to stop. */
export const watchInstallIds = (onSaved: () => void): (() => void) => {
	installIdWatchers.add(onSaved);
	return () => {
		installIdWatchers.delete(onSaved);
	};
};

/**
 * Keep this install's signer ID for `pubky` apart from the signer's records: when they are lost, an
 * identity whose Dispatch names this ID was managed by this Ring. Native has none before this install
 * signed for the identity. Tried again at the next resume.
 *
 * One kept from before is replaced only after a call that `wentThrough`: a restore cut off can have made
 * a new one, while the Dispatch still names the ID from before, and only that one finds the account.
 *
 * Returns whether that worked: false when the ID couldn't be read or saved.
 */
const rememberInstallId = async (
	pubky: string,
	secretKey: string,
	store: Store,
	wentThrough: boolean,
): Promise<boolean> => {
	try {
		const key = installIdKey(pubky);
		const id = await dispatchInstallId(secretKey, store.dir, store.key);
		if (id.isErr()) return false;
		if (!id.value) return true;
		const saved = await readKeychainEntry({ key });
		if (saved.status === 'found' && saved.value === id.value) return true;
		// One that can't be read may be there, too.
		if (!wentThrough && saved.status !== 'not_found') return true;
		const isSaved = (await setKeychainValue({ key, value: id.value })).isOk();
		if (isSaved) installIdWatchers.forEach(onSaved => onSaved());
		return isSaved;
	} catch {
		return false;
	}
};

/** Note who manages `pubky`, or why that is open. Another one is certain only as native's answer (`isAnswer`). */
const setNotice = (pubky: string, dispatchNotice: DispatchNotice | undefined, isAnswer = true): void => {
	const data = getPubkyDataFromStore(pubky);
	const isOther = dispatchNotice === 'other';
	// Who has to connect again, and who may, is up to the one that manages the pubky now. Without an answer that
	// can still be this Ring, and then the apps that the user revoked have to stay out.
	const dispatchRevokedApps = isOther && isAnswer ? undefined : data?.dispatchRevokedApps;
	// Nor may an approval that runs now note one again.
	if (isOther && isAnswer) {
		for (const [key, approval] of runningApprovals)
			if (key.startsWith(revocationKey(pubky, ''))) approval.noted = undefined;
	}
	// With one, this Ring didn't start a lost account again either: the user has nothing to hear of that.
	const dispatchReconnectUntold = isOther && isAnswer ? undefined : data?.dispatchReconnectUntold;
	// While another one manages the pubky no run is due, but only a run names the approvals that ended with that,
	// or finds out whether the revoked apps are still up to this Ring.
	const isRunDue = isOther && (data?.dispatchKeptUntried || !!dispatchRevokedApps?.length);
	const dispatchNoticeUnchecked = isRunDue || undefined;
	const dispatchNoticeUnsure = !isAnswer || undefined;
	const isSame =
		data?.dispatchNotice === dispatchNotice &&
		data?.dispatchNoticeUnchecked === dispatchNoticeUnchecked &&
		data?.dispatchNoticeUnsure === dispatchNoticeUnsure &&
		data?.dispatchReconnectUntold === dispatchReconnectUntold &&
		data?.dispatchRevokedApps === dispatchRevokedApps;
	if (isSame) return;
	setPubkyDataInStore(pubky, {
		dispatchNotice,
		dispatchNoticeUnchecked,
		dispatchNoticeUnsure,
		dispatchReconnectUntold,
		dispatchRevokedApps,
		...(isOther ? { dispatchReconnect: undefined } : {}),
	});
};

/** What is noted of the apps that the user has to connect again. They only hear of those that have a name. */
const asReconnect = (apps: string[]): ISetPubkyData => ({
	dispatchReconnect: apps,
	...(apps.every(isUnnamedApp) ? { dispatchReconnectUntold: undefined } : {}),
});

/** The user connected these apps again, and doesn't have to hear any more that they should. */
const noteConnected = (pubky: string, clientIds: string[]): void => {
	const noted = getPubkyDataFromStore(pubky)?.dispatchReconnect ?? [];
	const left = noted.filter(app => !clientIds.includes(app));
	if (left.length < noted.length) setPubkyDataInStore(pubky, asReconnect(left));
};

/** The names of the apps that a lost account didn't keep when the user had it started again, until they heard so. */
export const untoldReconnects = ({ dispatchReconnect, dispatchReconnectUntold }: ISetPubkyData): string[] =>
	dispatchReconnectUntold ? (dispatchReconnect ?? []).filter(app => !isUnnamedApp(app)) : [];

/**
 * This install manages `pubky`, and the user has to connect the apps in `reconnect` again. Without its
 * new ID kept (`isIdKept`), Ring couldn't tell that after losing its records: the next run asks again.
 */
const noteManaged = (pubky: string, reconnect: string[], isIdKept: boolean): void => {
	// Both at once: without the notice, no run asks for the names again.
	setPubkyDataInStore(pubky, {
		dispatchNotice: isIdKept ? undefined : 'retry',
		dispatchNoticeUnchecked: undefined,
		dispatchNoticeUnsure: undefined,
		...(reconnect.length ? asReconnect(reconnect) : { dispatchReconnectUntold: undefined }),
	});
	// A run before that couldn't send what was kept while another one managed it.
	resumedAt.delete(pubky);
};

const isTakeOverOpen = (pubky: string): boolean =>
	getPubkyDataFromStore(pubky)?.dispatchNotice === 'takeover-failed';

/** Whether another app or phone manages `pubky` as far as Ring knows, also while a take-over is open. */
const isManagedElsewhere = (pubky: string): boolean =>
	getPubkyDataFromStore(pubky)?.dispatchNotice === 'other' || isTakeOverOpen(pubky);

/** Whether no run is due for `pubky`, as another one manages it, or the user goes on with a take-over. */
const isUpToAnother = (pubky: string): boolean =>
	isManagedElsewhere(pubky) && !getPubkyDataFromStore(pubky)?.dispatchNoticeUnchecked;

/** Whether another one manages `pubky` by native's answer, and no run has yet to ask again. */
const isSurelyAnothers = (pubky: string): boolean => {
	const { dispatchNotice, dispatchNoticeUnchecked, dispatchNoticeUnsure } = getPubkyDataFromStore(pubky) ?? {};
	return dispatchNotice === 'other' && !dispatchNoticeUnchecked && !dispatchNoticeUnsure;
};

/** Have the next run ask whether another one manages `pubky`, as Ring thinks. */
const askAgain = (pubky: string): void => {
	if (getPubkyDataFromStore(pubky)?.dispatchNotice === 'other')
		setPubkyDataInStore(pubky, { dispatchNoticeUnchecked: true });
};

/** Whether this Ring doesn't manage `pubky` as far as it knows: another one does, or its account is lost. */
const isUnmanaged = (pubky: string): boolean =>
	isManagedElsewhere(pubky) || getPubkyDataFromStore(pubky)?.dispatchNotice === 'lost';

/** Whether the next run asks again who manages `pubky`: the last one was cut off or failed, or left that open. */
const isToAskAgain = (pubky: string): boolean => {
	const { dispatchNotice: notice, dispatchNoticeUnchecked } = getPubkyDataFromStore(pubky) ?? {};
	return notice === 'retry' || notice === 'clock' || notice === 'failed' || !!dispatchNoticeUnchecked;
};

/**
 * Whether this Ring manages `pubky`, as far as what is stored tells: it has signed for it, and no other app or
 * phone surely manages it by now. Also while its account is lost, and while a take-over is open, even before this
 * Ring has signed. Never while another app owns the key.
 *
 * `undefined` when only what Ring signed with could tell and it couldn't be read, as while the phone is locked, or
 * when none is kept while the next run asks again: Ring may have signed in a run that was cut off, or that couldn't
 * save the new signer ID.
 */
export const isManagedHere = async (pubky: string): Promise<boolean | undefined> => {
	if (refuseManagedPubky(pubky)) return false;
	if (isTakeOverOpen(pubky)) return true;
	if (isSurelyAnothers(pubky)) return false;
	const kept = await readKeychainEntry({ key: installIdKey(pubky) });
	if (kept.status === 'not_found') return isToAskAgain(pubky) ? undefined : false;
	return kept.status === 'found' || undefined;
};

/**
 * Why no call can sign for `pubky` until the user acts. A take-over that is still to be finished says more. What
 * only the pubky's record says is no answer (`isAnswer`).
 */
export const noteStopped = (pubky: string, notice: 'other' | 'lost' | 'restore', isAnswer = true): void => {
	if (!isTakeOverOpen(pubky)) setNotice(pubky, notice, isAnswer);
};

/** Whether the signer couldn't go on for `pubky`, and nothing has shown since that it can. */
const isRefusalNoted = (pubky: string): boolean => getPubkyDataFromStore(pubky)?.dispatchNotice === 'restore';

/** A call that needs the signer went through: the refusal `restore` goes. A restore that is open stays so. */
const noteSignerWorks = (pubky: string): void => {
	const { dispatchNotice, dispatchNoticeUnchecked } = getPubkyDataFromStore(pubky) ?? {};
	if (dispatchNotice === 'restore') setNotice(pubky, dispatchNoticeUnchecked ? 'retry' : undefined);
};

/**
 * The refusal `restore`. Not over another one that manages the pubky, whose button takes it over, nor over a lost
 * account, whose button does the same.
 */
const noteRestoreRefused = (pubky: string): void => {
	const noted = getPubkyDataFromStore(pubky)?.dispatchNotice;
	if (noted === 'other' || noted === 'lost' || noted === 'restore') return;
	const isAsked = isToAskAgain(pubky);
	noteStopped(pubky, 'restore');
	// A restore that is still open is asked for again, as a Dispatch that fails for a moment answers this, too.
	if (isAsked && getPubkyDataFromStore(pubky)?.dispatchNotice === 'restore')
		setPubkyDataInStore(pubky, { dispatchNoticeUnchecked: true });
};

/** Run a call that signs for `pubky`, then keep the signer ID it may have made. */
const signing = <T>(
	call: () => Promise<Result<T>>,
	pubky: string,
	secretKey: string,
	store: Store,
): Promise<Result<T>> =>
	inTurn(pubky, async (): Promise<Result<T>> => {
		const refused = refuseSigning(pubky);
		if (refused) return err(refused);
		// Wiped while this waited.
		if (store.key === wipedKey) return err(i18n.t('auth.dispatchRefused.any'));
		const result = await call();
		if (result.isErr() && isSignedElsewhere(result.error)) noteStopped(pubky, 'other');
		else if (result.isErr() && isAccountLost(result.error)) noteStopped(pubky, 'lost');
		else if (result.isErr() && isRestoreRefused(result.error)) noteRestoreRefused(pubky);
		await rememberInstallId(pubky, secretKey, store, result.isOk());
		return result;
	});

/**
 * The take-over the user asked for, or the one more try after it was stopped. That one takes the place of nobody
 * but the signer there was when they asked: they may have chosen another one since.
 */
type TakeOver = 'asked' | 'again';
/**
 * What the user asked for on the pubky's page: that this Ring takes the pubky over from another app or phone,
 * or only that the account the Dispatch lost starts again. That never takes it from another one.
 */
export type ManageRequest = 'takeOver' | 'start';
/** The apps that a `ManageRequest` would disconnect. The `survey` is the user's yes to losing exactly these. */
export type AppsToLose = { lost: string[]; survey: string };
// What stays noted of a take-over that closing the app stops, and of one that fails. After the second
// try only the user goes on: Ring just finds out whether it manages the pubky by then (`retry`). A second
// try that couldn't even find out who does doesn't count.
const TAKE_OVER_NOTICES: Record<TakeOver, { stopped: DispatchNotice; failed: DispatchNotice }> = {
	asked: { stopped: 'takeover-failed', failed: 'takeover-failed' },
	again: { stopped: 'retry', failed: 'other' },
};

const restore = async (
	pubky: string,
	secretKey: string,
	request: TakeOver | 'start' | undefined,
	confirmed?: string,
): Promise<Result<AppsToLose | undefined>> => {
	const isStart = request === 'start';
	const takeOver = isStart ? undefined : request;
	const notices = takeOver && TAKE_OVER_NOTICES[takeOver];
	/** Note that a try was `stopped`, as while it is under way, or `failed`: it left open who manages the pubky. */
	const noteOpen = (step: 'stopped' | 'failed', notice: DispatchNotice): void => {
		const noted = getPubkyDataFromStore(pubky)?.dispatchNotice;
		if (notices) setNotice(pubky, notices[step], false);
		// Another one does as far as Ring knows, and only an answer changes that: the button on the pubky's page
		// stays, and so does what the user hears of a revocation. The next run asks again.
		else if (noted === 'other') askAgain(pubky);
		// The page offers to set the pubky up again until that worked, and the next run asks again all the same.
		else if (noted === 'restore') setPubkyDataInStore(pubky, { dispatchNoticeUnchecked: true });
		// The page offers to start a lost account until that worked, or another one did.
		else if (noted !== 'lost') setNotice(pubky, notice);
	};
	const failed = (error: Error, notice: DispatchNotice): Result<undefined> => {
		// These are answers.
		if (!notices && notice === 'restore') noteRestoreRefused(pubky);
		else if (!notices && (notice === 'other' || notice === 'lost')) setNotice(pubky, notice);
		else noteOpen('failed', notice);
		return err(error);
	};
	// The buttons on the pubky's page aren't about an app.
	const notReady = i18n.t(isStart || takeOver === 'asked' ? 'manageInRing.failed' : 'auth.dispatchNotReady');
	const store = await requireStore(pubky);
	const refused = refuseSigning(pubky);
	if (refused) return err(refused);
	// Setting up that gets no further never called the signer: it leaves no restore open.
	if (store.isErr()) return isStart ? err(store.error) : failed(store.error, 'failed');
	const { dir, key } = store.value;
	const isAgain = takeOver === 'again';
	// Open while it waits: if the app is closed meanwhile, the next start goes on with it.
	if (takeOver) setNotice(pubky, 'takeover-failed');
	return inTurn(pubky, async (): Promise<Result<AppsToLose | undefined>> => {
		const refusedNow = refuseSigning(pubky);
		if (refusedNow) return err(refusedNow);
		// The user hears of the apps that a lost account doesn't keep, whichever answer names them. Not when they
		// agreed to lose them, or took the pubky over.
		if (isStart && !confirmed)
			setPubkyDataInStore(pubky, { dispatchReconnect: undefined, dispatchReconnectUntold: true });
		else if (request && !isAgain) setPubkyDataInStore(pubky, { dispatchReconnectUntold: undefined });
		// Noted and saved before it starts: the app may be closed meanwhile. Any later call finishes it then,
		// but only asking again tells which apps have to connect again.
		const wasOpen = isToAskAgain(pubky);
		noteOpen('stopped', 'retry');
		const saved = flushStore();
		await (takeOver ? saved : saved.catch(() => undefined));
		const remembered = takeOver ? undefined : await readKeychainEntry({ key: installIdKey(pubky) });
		// Native knows this install by its records, too. Without those, and with the ID unreadable, a signer
		// that seems to be another one may have been this one.
		const isUnsure = remembered?.status === 'error';
		const id = remembered?.status === 'found' ? remembered.value : undefined;
		const replaced = isAgain ? getPubkyDataFromStore(pubky)?.dispatchTakeOverFrom : id;
		// The user's tap starts a lost account again, but never in place of another one that was faster.
		const restored =
			takeOver === 'asked'
				? await dispatchTakeOverSigning(secretKey, dir, key, confirmed)
				: await dispatchRestore(secretKey, dir, key, replaced, confirmed, isStart || isAgain);
		const isSigning = restored.isOk() && restored.value.state === 'signing';
		const isIdKept = await rememberInstallId(pubky, secretKey, store.value, isSigning);
		if (restored.isErr()) {
			const pending = dispatchPending(restored.error);
			const clockOff = isClockOff(restored.error) ? i18n.t('auth.dispatchPending.clock') : undefined;
			if (isAgain && pending) {
				// Who manages the pubky now couldn't be found out: that one more try is still to come.
				setNotice(pubky, 'takeover-failed', false);
				return err(clockOff ?? notReady);
			}
			if (clockOff) return failed(new Error(clockOff), 'clock');
			if (request && isRingOutdated(restored.error)) {
				const outdated = i18n.t('auth.dispatchOutdated');
				return failed(new DispatchError('dispatch-refused/update-required', outdated), 'failed');
			}
			const another = isSignedElsewhere(restored.error);
			// Setting up found out more: the account is lost.
			if (isStart && isAccountLost(restored.error)) setNotice(pubky, 'lost');
			if (isStart && isRestoreRefused(restored.error)) {
				noteRestoreRefused(pubky);
				// Nor does a refusal of the user's own tap leave anything open.
				if (!wasOpen && isRefusalNoted(pubky)) {
					setPubkyDataInStore(pubky, { dispatchNoticeUnchecked: undefined });
					return err(new Error(notReady));
				}
			}
			// The other texts are about a request to approve, and the buttons have none.
			if (pending || takeOver || (isStart && !another)) return failed(new Error(notReady), 'retry');
			if (another && isUnsure) return failed(new Error(notReady), 'retry');
			if (isAccountLost(restored.error)) return failed(dispatchError(restored.error), 'lost');
			if (isRestoreRefused(restored.error)) return failed(dispatchError(restored.error), 'restore');
			return failed(dispatchError(restored.error), another ? 'other' : 'failed');
		}
		const { state, reconnect } = restored.value;
		// Going on would disconnect apps, which only the user can agree to. Nothing was changed: the pubky's
		// page has the button, and the next start doesn't ask again for a take-over the user started.
		if (state === 'confirm') {
			// Its records are gone, and with them what was kept: no run could name that.
			noteTried(pubky);
			// Nor did a lost account start again: there is nothing to hear of that.
			setPubkyDataInStore(pubky, { dispatchReconnectUntold: undefined });
			// Nobody else manages a lost account, or the pubky the user sets up again: its button stays.
			const noted = getPubkyDataFromStore(pubky)?.dispatchNotice;
			if (!isStart || (noted !== 'lost' && noted !== 'restore')) setNotice(pubky, 'other');
			// A no to the user's own tap leaves nothing open.
			else if (noted === 'restore') setPubkyDataInStore(pubky, { dispatchNoticeUnchecked: undefined });
			const { lost, survey } = restored.value;
			// Only the user's own tap asks them, and only when it can name what they would lose.
			if (!request || isAgain || !survey || !lost.length || lost.some(isUnnamedApp)) return err(notReady);
			// Saved before the question: closing Ring instead of an answer is a no, and the next start leaves it at that.
			const isSaved = await flushStore().then(
				() => true,
				() => false,
			);
			return isSaved ? ok({ lost, survey }) : err(notReady);
		}
		if (state === 'other') {
			if (isUnsure) return failed(new Error(notReady), 'retry');
			setNotice(pubky, 'other');
			return err(new DispatchError('dispatch-refused/other-signer', i18n.t('auth.dispatchRefused.other-signer')));
		}
		// With `none` there is no account yet that an ID could find.
		noteManaged(pubky, reconnect, isIdKept || !isSigning);
		// Nobody managed it. When Bitkit still sets up an account for it, that is a question of its own.
		if (takeOver && !isSigning) setPubkyDataInStore(pubky, { manageInRingAsked: undefined });
		return ok(undefined);
	});
};

const restores: PubkyQueue = new Map();
const queueRestore = (
	pubky: string,
	secretKey: string,
	request: TakeOver | 'start' | undefined,
	isDue: () => boolean = () => true,
	confirmed?: string,
): Promise<Result<AppsToLose | undefined>> =>
	enqueue(restores, pubky, async () =>
		isDue() ? restore(pubky, secretKey, request, confirmed) : ok(undefined),
	);

/**
 * Set this install's signer for `pubky` up again when its records are gone, as after a reinstall.
 * Does nothing for a pubky another app or phone manages, unless the user made the `request` to take it
 * over: that one stops managing it. An account that the Dispatch lost starts again only for either request.
 * One at a time, and what it finds is on the pubky's page.
 *
 * Returns the apps that the `request` would disconnect, if any: nothing was done then. The same call goes on with
 * their survey as `confirmed`, once the user agreed. If anything changed since, it returns what they would lose now.
 */
export const restoreDispatch = (
	pubky: string,
	secretKey: string,
	request?: ManageRequest,
	confirmed?: string,
): Promise<Result<AppsToLose | undefined>> =>
	// A stopped take-over stays noted until `finishTakeOver` goes on with it.
	queueRestore(
		pubky,
		secretKey,
		request === 'takeOver' ? 'asked' : request,
		() => request === 'takeOver' || !isTakeOverOpen(pubky),
		confirmed,
	);

/**
 * Go on with a take-over that was stopped: the user asked for it, so once more without a question.
 * After that only they start it.
 */
const finishTakeOver = (pubky: string, secretKey: string): Promise<Result<unknown>> =>
	// One still running has this notice too: nothing is left to do once it went through.
	queueRestore(pubky, secretKey, 'again', () => isTakeOverOpen(pubky));

/**
 * Settles once the restores and the other calls that sign for `pubky`, asked for until now, are
 * done: an approval waits for them, and its deadline starts after that.
 */
export const dispatchTurn = async (pubky: string): Promise<void> => {
	await Promise.all([restores.get(pubky), signerCalls.get(pubky)]);
};

/**
 * Calls `onFree` each time the calls that sign for `pubky` are done: one may have renewed the
 * certificate that a review shows. Returns how to stop.
 */
export const watchDispatchTurns = (pubky: string, onFree: () => void): (() => void) => {
	turnWatchers.set(onFree, pubky);
	return () => {
		turnWatchers.delete(onFree);
	};
};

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
 * records stay unless their key went too. `cleanup`: the keys are gone, but not the records, which
 * nothing can read any more. The next wipe or load tries to delete them again.
 */
export type WipeStage = 'records' | 'keys' | 'cleanup';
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
			// One that ends can have started another.
			while (running.size) await Promise.all(running);
			wipedKey = saved.status === 'found' ? saved.value : undefined;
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
		const left = moved ? aside : dir;
		await RNFS.unlink(left).catch(() => undefined);
		resumedAt.clear();
		const isLeft = await RNFS.exists(left).catch(() => true);
		return isLeft ? failed('cleanup', 'The records could not be deleted') : ok(undefined);
	});
	queue = next.catch(() => undefined);
	return next;
};

/** The user knows that what is kept needs an update of Ring. Runs go on: it can be about one app only. */
export const noteOutdatedTold = (pubky: string): void => setPubkyDataInStore(pubky, { dispatchOutdatedTold: true });

/**
 * The user was shown why an approval failed with `error`: no run says again that Ring needs an update.
 * Except for a revocation that is kept, as that isn't about it.
 */
export const noteOutdatedShown = (pubky: string, error: Error): void => {
	if (isRingOutdated(error) && !getPubkyDataFromStore(pubky)?.dispatchRevoking?.length)
		noteOutdatedTold(pubky);
};

/**
 * The signer's store, made on the first approval. Open it before the approval starts. Without a
 * signer for `pubky` in it, an earlier one of this install is set up again first: else the approval
 * would count as another install's. A take-over that was stopped is finished first. `waitForSigner`
 * is called before a restore that has to wait for a run which began meanwhile.
 */
export const openDispatchStore = async (
	pubky: string,
	secretKey: string,
	waitForSigner?: () => Promise<void>,
): Promise<Result<DispatchStore>> => {
	const managed = refuseManagedPubky(pubky);
	if (managed) return err(managed);
	// Waits for a restore under way too.
	const taken = await finishTakeOver(pubky, secretKey);
	if (taken.isErr()) return err(taken.error);
	const store = await requireStore(pubky);
	if (store.isErr()) return store;
	const { dir, key } = store.value;
	const id = await track(dispatchInstallId(secretKey, dir, key));
	// The approval itself says what is wrong with records that can't be read. A signer that is busy
	// is there.
	if (id.isErr() || id.value) return store;
	if (restores.has(pubky) || signerCalls.has(pubky)) await waitForSigner?.();
	const restored = await restoreDispatch(pubky, secretKey);
	return restored.isOk() ? store : err(restored.error);
};

/** Note what a later run can finish. None can tell whether an unconfirmed approval reached its app. */
const noteKept = (pubky: string, error: Error): void => {
	const pending = dispatchPending(error);
	if (!pending || pending === 'unconfirmed') return;
	setPubkyDataInStore(pubky, {
		dispatchKeptAt: Date.now(),
		dispatchKeptUntried: true,
		dispatchOutdatedTold: undefined,
	});
};

/**
 * Note why the approvals ended that a run found so, until the user was told: native names each only once. A
 * reason keeps its code and the app it names. The rest of the error can be private.
 */
const noteEnded = async (pubky: string, { approvals, due }: DispatchResumed): Promise<void> => {
	const ended = approvals.filter(({ outcome }) => outcome === 'dropped');
	if (!ended.length) return;
	// Noted before the approvals are: their message names the button only while it is there.
	if (ended.some(({ error }) => error && dispatchRefusal(error) === 'restore')) noteRestoreRefused(pubky);
	const reasons = ended.map(({ appId, error }): [string, string] => {
		// Without its own, the signer stopped for all of them. Otherwise the approval's hour was over.
		const reason = error ?? due ?? '';
		const refusal = dispatchRefusal(reason);
		const code = `dispatch-refused/${refusal}`;
		// The user signs in from the app again, as after that hour: no review is open that could be shown anew.
		const isOver = !refusal || OUTDATED_REVIEW.includes(code);
		return [appId, isOver ? '' : `${code}: ${dispatchLabelHolder(reason) ?? ''}`];
	});
	setPubkyDataInStore(pubky, {
		dispatchEnded: { ...getPubkyDataFromStore(pubky)?.dispatchEnded, ...Object.fromEntries(reasons) },
	});
	await flushStore().catch(() => undefined);
};

/** The user doesn't have to hear any more why the approvals ended that `isOver` picks. */
const forgetEnded = (pubky: string, isOver: (appId: string, reason: string) => boolean): void => {
	const ended = Object.entries(getPubkyDataFromStore(pubky)?.dispatchEnded ?? {});
	const left = ended.filter(([appId, reason]) => !isOver(appId, reason));
	if (left.length < ended.length) setPubkyDataInStore(pubky, { dispatchEnded: Object.fromEntries(left) });
};

/** A run tried what is kept. */
const noteTried = (pubky: string): void => {
	if (getPubkyDataFromStore(pubky)?.dispatchKeptUntried)
		setPubkyDataInStore(pubky, { dispatchKeptUntried: undefined });
};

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
	const endApproval = await allowRevokedApp(pubky, review.clientId);
	// Native refuses an app whose revocation is still open before it signs. After any other failure, the app
	// may still have got something.
	let isGivenNothing = false;
	try {
		const res = await signing(
			() => dispatchApproveRequest(authUrl, secretKey, store.dir, store.key, review),
			pubky,
			secretKey,
			store,
		);
		// Its sheet says how this one went.
		forgetEnded(pubky, appId => appId === review.appId);
		if (res.isErr()) {
			noteKept(pubky, res.error);
			isGivenNothing = OUTDATED_REVIEW.includes(`dispatch-refused/${refusalIn(res.error)}`);
			// Kept, but its runs wait until this Ring manages the pubky.
			if (dispatchPending(res.error) === 'retry' && isManagedElsewhere(pubky))
				return err(new DispatchError('dispatch-pending/retry', i18n.t('auth.dispatchNotReady')));
			return err(dispatchError(res.error));
		}
		noteConnected(pubky, [review.clientId]);
		// This Ring manages the pubky now. A notice stays until the run after this went through: the approval
		// may have finished a restore, and only asking again tells which apps have to connect again.
		const notice = getPubkyDataFromStore(pubky)?.dispatchNotice;
		if (notice === 'other' || notice === 'lost') setNotice(pubky, 'retry');
		noteSignerWorks(pubky);
		return ok('success');
	} finally {
		endApproval(isGivenNothing);
	}
};

/** Whether an approval on this device enrolled the app `clientId` for `pubky`. */
export const isDispatchAppEnrolled = async (clientId: string, pubky: string): Promise<Result<boolean>> => {
	const store = await getStore(false);
	if (store.isErr()) return err(store.error);
	if (!store.value) return ok(false);
	return track(dispatchAppEnrolled(clientId, toZ32Pubky(pubky), store.value.dir, store.value.key));
};

/**
 * Those of the `clientIds` found enrolled that Ring can say have Paykit access. Native calls every app
 * enrolled as long as it has one without its client ID, also while that is being revoked, and while a
 * restore is unfinished. Then it is one of those native lists, one whose revocation the Dispatch has yet
 * to take, which native doesn't list, or one that the `grants` tell: native goes by them, too, when it
 * revokes an app.
 */
export const knownDispatchApps = async (
	clientIds: string[],
	pubky: string,
	grants: GrantInfo[] = [],
): Promise<string[]> => {
	const store = await getStore(false);
	if (store.isErr()) return [];
	if (!store.value) return clientIds;
	const { dir, key } = store.value;
	const publicKey = toZ32Pubky(pubky);
	// No app has this as its client ID.
	const anyEnrolled = await track(dispatchAppEnrolled(UNNAMED_APP, publicKey, dir, key));
	if (anyEnrolled.isErr()) return [];
	if (!anyEnrolled.value) return clientIds;
	const listed = await track(dispatchEnrolledApps(publicKey, dir, key));
	if (listed.isErr()) return [];
	const known = [...listed.value, ...(getPubkyDataFromStore(pubky)?.dispatchRevoking ?? [])];
	const unnamed = known.filter(isUnnamedApp).map(app => app.slice(UNNAMED_APP.length));
	// Without one, a restore is unfinished, or the last one is being revoked by its client ID.
	const owners = (unnamed.length ? unnamed : grantedDispatchApps(grants)).map(app => dispatchAppOwner(grants, app));
	return clientIds.filter(clientId => known.includes(clientId) || owners.includes(clientId));
};

/**
 * Those of the `clientIds` that native lists, by their client ID or as the `grants` tell. It lists only apps
 * that an approval was signed for, so revoking one goes to the Dispatch. An app that only has a request which
 * isn't signed yet also counts as enrolled. Native then just drops that, and another one can have approved the app.
 */
export const signedDispatchApps = async (
	clientIds: string[],
	pubky: string,
	grants: GrantInfo[],
): Promise<string[]> => {
	const store = await getStore(false);
	if (store.isErr() || !store.value) return [];
	const { dir, key } = store.value;
	const listed = await track(dispatchEnrolledApps(toZ32Pubky(pubky), dir, key));
	if (listed.isErr()) return [];
	const unnamed = listed.value.filter(isUnnamedApp).map(app => app.slice(UNNAMED_APP.length));
	const owners = unnamed.map(app => dispatchAppOwner(grants, app));
	return clientIds.filter(clientId => listed.value.includes(clientId) || owners.includes(clientId));
};

// Revocations noted that native may not have recorded yet, so a run can't have sent them.
const recording = new Set<string>();
const revocationKey = (pubky: string, clientId: string): string => `${pubky}\n${clientId}`;

/** Note that the app `clientId` is being revoked, or that it is done. Saved with the pubky. */
const noteRevoking = (pubky: string, clientId: string, isOpen: boolean): void => {
	const noted = getPubkyDataFromStore(pubky)?.dispatchRevoking ?? [];
	if (noted.includes(clientId) === isOpen) return;
	setPubkyDataInStore(pubky, {
		dispatchRevoking: isOpen ? [...noted, clientId] : noted.filter(id => id !== clientId),
	});
};

const revokedApp = (pubky: string, clientId: string): RevokedApp | undefined =>
	getPubkyDataFromStore(pubky)?.dispatchRevokedApps?.find(app => app.clientId === clientId);

const noteRevokedApp = (pubky: string, app: RevokedApp): void => {
	const others = (getPubkyDataFromStore(pubky)?.dispatchRevokedApps ?? []).filter(
		({ clientId }) => clientId !== app.clientId,
	);
	setPubkyDataInStore(pubky, { dispatchRevokedApps: [...others, app] });
};

/** The app `clientId` has nothing left that it gave itself, or the user lets it in again. */
export const forgetRevokedApp = (pubky: string, clientId: string): void => {
	if (!revokedApp(pubky, clientId)) return;
	const { dispatchRevokedApps } = getPubkyDataFromStore(pubky);
	setPubkyDataInStore(pubky, { dispatchRevokedApps: dispatchRevokedApps?.filter(app => app.clientId !== clientId) });
};

/**
 * The user lets the app `clientId` in again: what it gets from now on stays. Saved before anything is signed,
 * as Ring can be closed right after that. Call what it returns once the approval ends. When the last one of the
 * app ends and none may have given it anything, its revocation, if still open, goes on to remove what was noted.
 */
export const allowRevokedApp = async (
	pubky: string,
	clientId: string,
): Promise<(isGivenNothing: boolean) => void> => {
	const key = revocationKey(pubky, clientId);
	const approval = runningApprovals.get(key) ?? { running: 0, isAnyGiven: false };
	runningApprovals.set(key, approval);
	approval.running += 1;
	const app = revokedApp(pubky, clientId);
	if (app) {
		approval.noted ??= app;
		forgetRevokedApp(pubky, clientId);
		await flushStore().catch(() => undefined);
	}
	return isGivenNothing => {
		approval.isAnyGiven ||= !isGivenNothing;
		approval.running -= 1;
		if (approval.running) return;
		runningApprovals.delete(key);
		const { noted, isAnyGiven } = approval;
		const isOpen = getPubkyDataFromStore(pubky)?.dispatchRevoking?.includes(clientId);
		// One revoked again meanwhile is noted as it is now.
		if (noted && !isAnyGiven && isOpen && !revokedApp(pubky, clientId)) noteRevokedApp(pubky, noted);
	};
};

/** The apps the user revoked before the Dispatch took it, as it has by now, with what they gave themselves. */
export const settledRevocations = (pubky: string): RevokedApp[] => {
	const { dispatchRevokedApps = [], dispatchRevoking = [] } = getPubkyDataFromStore(pubky) ?? {};
	return dispatchRevokedApps.filter(({ clientId }) => !dispatchRevoking.includes(clientId));
};

/**
 * The apps native lists for `publicKey`. Bitkit enrolls itself in a pubky it manages, so no grant tells
 * its client ID after a take-over. Native learns it here from the Bitkit on this phone, and keeps it.
 */
const listEnrolled = async (publicKey: string, { dir, key }: Store): Promise<Result<string[]>> => {
	const listed = await dispatchEnrolledApps(publicKey, dir, key);
	if (listed.isErr() || !listed.value.some(isUnnamedApp)) return listed;
	const shared = await listBitkitApps(publicKey);
	for (const { appId, clientId } of shared) {
		// Native names only an app that it lists by this App ID.
		await dispatchNameApp(appId, clientId, publicKey, dir, key);
	}
	// Whatever native answered: another refresh can have named the app since the list was read.
	return shared.length ? dispatchEnrolledApps(publicKey, dir, key) : listed;
};

/** The apps approved on this device, and whether they are all: Ring may fail to read some. */
export type EnrolledApps = { apps: string[]; isComplete: boolean };

/**
 * The client IDs of the apps approvals on this device enrolled for `pubky`, used or not. With those
 * whose revocation the Dispatch has yet to take, which native leaves out: the user can try again,
 * unless another app or phone manages the pubky. Then they come back once this Ring does.
 */
export const enrolledDispatchApps = async (pubky: string): Promise<EnrolledApps> => {
	const store = await getStore(false);
	if (store.isErr()) return { apps: [], isComplete: false };
	if (!store.value) return { apps: [], isComplete: true };
	const { value } = store;
	const { dir, key } = value;
	return track(
		(async (): Promise<EnrolledApps> => {
			const enrolled = await listEnrolled(toZ32Pubky(pubky), value);
			const apps = new Set(enrolled.isOk() ? enrolled.value : []);
			let isComplete = enrolled.isOk();
			const revoking = isManagedElsewhere(pubky) ? [] : getPubkyDataFromStore(pubky)?.dispatchRevoking;
			for (const clientId of revoking ?? []) {
				const isOpen = await dispatchAppEnrolled(clientId, toZ32Pubky(pubky), dir, key);
				if (isOpen.isErr()) isComplete = false;
				// One that can't be checked may still be open.
				if (isOpen.isErr() || isOpen.value) apps.add(clientId);
				// A run sent it.
				else noteRevoking(pubky, clientId, false);
			}
			return { apps: [...apps], isComplete };
		})(),
	);
};

/**
 * Whether a revocation that failed with `error` is kept, so that the next run sends it. Before it is,
 * the error has no code, or says that the records can't be read (`store`). The app's Homeserver
 * grants may then be all that tells which app it is.
 */
export const isRevocationKept = (error: Error): boolean => {
	const refusal = dispatchRefusal(error);
	// `restore` is kept, and can come from what the Dispatch answers: it must not hold up a removal.
	return refusal ? refusal !== 'store' : !!dispatchPending(error);
};

/** Whether the Dispatch has yet to take the revocation kept for the app `clientId`, after the run `sent`. */
const isRevocationOpen = async (
	clientId: string,
	pubky: string,
	{ dir, key }: Store,
	sent: Result<boolean>,
): Promise<boolean> => {
	const publicKey = toZ32Pubky(pubky);
	const enrolled = await dispatchAppEnrolled(clientId, publicKey, dir, key);
	if (enrolled.isOk() && !enrolled.value) return false;
	const listed = await dispatchEnrolledApps(publicKey, dir, key);
	if (listed.isErr()) return true;
	// Native lists no app whose revocation is open: one it lists was approved anew since.
	if (listed.value.includes(clientId)) return false;
	return !(sent.isOk() && listed.value.some(isUnnamedApp));
};

// How long a toast stays unless it says so itself, and what its animations take.
const TOAST_MS = 4000;
const TOAST_ANIMATIONS_MS = 500;
// How many messages are about to be shown, or are on the screen, and what the runs have to say after that.
let holders = 0;
const held: (() => void)[] = [];

/**
 * Have what the runs say wait for a result that the caller will show: a toast takes the place of the one
 * before at once. Returns what to call when it is shown, with the toast if it is one. `onSeen` is called once
 * that had its time: not when another one took its place, or Ring wasn't in front all the while.
 */
export const holdMessages = (): ((toast?: { durationMs?: number }, onSeen?: () => void) => void) => {
	holders += 1;
	const release = (): void => {
		holders -= 1;
		// One after the other: one that is shown holds the rest.
		while (!holders && held.length) held.shift()?.();
	};
	return (toast, onSeen) => {
		if (!toast) return release();
		const own = shownToasts();
		let wasCovered = AppState.currentState !== 'active';
		// `inactive` counts, too: iOS has the other apps, its notifications or a question in front of Ring then. That
		// can be short, but to read a message twice is better than never.
		const subscription = AppState.addEventListener('change', state => {
			wasCovered ||= state !== 'active';
		});
		setTimeout(
			() => {
				subscription.remove();
				if (shownToasts() === own && !wasCovered) onSeen?.();
				release();
			},
			(toast.durationMs ?? TOAST_MS) + TOAST_ANIMATIONS_MS,
		);
	};
};

// How long Ring may take to leave the screen once it is about to open another app.
const LEAVE_MS = 5000;
// How many wait for that.
let leaving = 0;

/**
 * Have what the runs say wait while Ring opens another app: on its way out nobody would see it. In the
 * background it isn't shown, and is said when Ring is opened again. Ends by itself, as Ring can also stay.
 */
export const holdWhileLeaving = (): void => {
	// It has left already.
	if (AppState.currentState === 'background') return;
	leaving += 1;
	const release = holdMessages();
	let isLate = false;
	const endIn = (state?: string | null): void => {
		// Not while iOS asks whether Ring may open that app: Ring is `inactive` behind the question. Nor while Ring
		// doesn't know yet whether it is in front.
		if (state !== 'background' && (!isLate || state !== 'active')) return;
		clearTimeout(timer);
		subscription.remove();
		leaving -= 1;
		release();
	};
	const subscription = AppState.addEventListener('change', endIn);
	const timer = setTimeout(() => {
		isLate = true;
		endIn(AppState.currentState);
	}, LEAVE_MS);
};

/**
 * Call `show` once no message is on the screen. Not while Ring is in the background, where an approval leaves it
 * when it opens the app: nobody would see it, and what wasn't shown is said again when Ring is opened. Nor while a
 * consent sheet is in front: Ring counts as `active` then, too, and Android would draw the message on the sheet.
 */
export const whenFree = (show: () => void): void => {
	// The user may be leaving Ring, iOS asks something in front of it, or Ring has only just started.
	const state = AppState.currentState;
	if (state !== 'active' && state !== 'background' && !leaving) holdWhileLeaving();
	if (holders) held.push(() => whenFree(show));
	else if (state === 'active' && !isConsentSheetInFront()) show();
};

/** Show the result of what the user did, at once. What the runs say comes after it. */
export const showResult = (toast: TwoLineToastOptions, onSeen?: () => void): void => {
	showToast(toast);
	holdMessages()(toast, onSeen);
};

/**
 * Show a message about `pubky` from a run, which can be of any pubky: no sheet says which one it is. Until
 * `onSeen` it isn't said, and Ring says it again.
 */
const tell = (pubky: string, { message }: Error, time: { durationMs?: number }, onSeen: () => void): void => {
	const data = getPubkyDataFromStore(pubky);
	// Deleted meanwhile.
	if (!data) return;
	showResult({ type: 'error', title: getPubkyDisplayName(data), description: message, ...time }, onSeen);
};

const isOutdatedReason = (reason: string): boolean => dispatchRefusal(reason) === 'update-required';

/** What the user hears of an approval that ended for `reason`. */
const whyEnded = (pubky: string, reason: string): Error => {
	const refusal = dispatchRefusal(reason) ?? '';
	// These texts name a button on the pubky's page. Once that has gone, the user only has to try again.
	const noted = getPubkyDataFromStore(pubky)?.dispatchNotice;
	const isGone =
		refusal === 'account-lost'
			? noted !== 'lost'
			: refusal === 'restore'
				? noted !== 'restore' && noted !== 'lost'
				: OTHER_SIGNER.includes(refusal) && !isManagedElsewhere(pubky);
	return reason && !isGone ? dispatchError(new Error(reason)) : new Error(i18n.t('auth.dispatchNotReady'));
};

/**
 * Say why approvals ended that were kept for `pubky`, one reason after the other. Also when Ring is opened: it
 * may have been closed before it could.
 */
export const tellEnded = (pubky: string): void =>
	whenFree(() => {
		const ended = Object.entries(getPubkyDataFromStore(pubky)?.dispatchEnded ?? {});
		const [first] = ended;
		if (!first) return;
		const why = whyEnded(pubky, first[1]);
		// The text doesn't name the app that asked: once is enough for all that it is true of.
		const said = ended.filter(([, reason]) => whyEnded(pubky, reason).message === why.message);
		tell(pubky, why, toastTime(why), () => {
			forgetEnded(pubky, (appId, reason) => said.some(([id, other]) => id === appId && other === reason));
			noteOutdatedShown(pubky, why);
		});
		tellEnded(pubky);
	});

/**
 * Note what the apps `clientIds` gave themselves since the user revoked them, right before a run sends that. A
 * grant that isn't there yet can also be one that the user gives an app on another phone, or with a passkey, and
 * the clocks of two phones don't tell these apart. So it stays, and Authorized Apps shows it.
 */
const noteOwnGrants = async (pubky: string, clientIds: string[], { dir, key }: Store): Promise<void> => {
	const isNoted = (clientId: string): boolean => !!revokedApp(pubky, clientId);
	if (!clientIds.some(isNoted)) return;
	const listing = listAuthorizedGrants({ pubky, dispatch: getDispatch() }).catch(() => undefined);
	const listed = await inTime(listing);
	if (!listed?.isOk()) return;
	// While it lists an unnamed app, native calls every app enrolled.
	const anyUnnamed = await dispatchAppEnrolled(UNNAMED_APP, toZ32Pubky(pubky), dir, key);
	if (anyUnnamed.isErr() || anyUnnamed.value) return;
	let isAnyNoted = false;
	for (const clientId of clientIds) {
		// The Dispatch may have taken it already, in a run whose end Ring didn't see.
		const enrolled = await dispatchAppEnrolled(clientId, toZ32Pubky(pubky), dir, key);
		if (enrolled.isErr() || !enrolled.value || !isNoted(clientId)) continue;
		const own = listed.value.grants.filter(grant => isDirect(grant) && grant.client_id === clientId);
		noteRevokedApp(pubky, { clientId, grantIds: own.map(grant => grant.grant_id) });
		isAnyNoted = true;
	}
	// Ring can be closed once the Dispatch took it. No later run notes them then.
	if (isAnyNoted) await flushStore().catch(() => undefined);
};

/**
 * Finish what is kept for `pubky`. Without an error the signer's own work is done, and the revocations kept
 * before it are sent. Native says so itself when asked for the app, except while it calls every app enrolled.
 * Returns whether the approvals are done, too: one that has to wait needs another run.
 */
const runKept = async (pubky: string, secretKey: string, { dir, key }: Store): Promise<Result<boolean>> => {
	const noted = getPubkyDataFromStore(pubky)?.dispatchRevoking ?? [];
	const revoking = noted.filter(id => !recording.has(revocationKey(pubky, id)));
	await noteOwnGrants(pubky, revoking, { dir, key });
	const resumed = await dispatchResume(secretKey, dir, key);
	if (resumed.isErr()) return err(resumed.error);
	const { approvals, due } = resumed.value;
	await noteEnded(pubky, resumed.value);
	const completed = approvals.filter(({ outcome }) => outcome === 'completed');
	noteConnected(
		pubky,
		completed.map(({ clientId }) => clientId),
	);
	if (completed.length) noteSignerWorks(pubky);
	const isThrough = !approvals.some(({ outcome }) => outcome === 'pending');
	const why = due === null ? undefined : new Error(due);
	// When the signer stopped for good, nothing that was kept is left to try either.
	if (isThrough && (!why || isSignedElsewhere(why) || isAccountLost(why))) noteTried(pubky);
	if (why) return err(why);
	if (!revoking.length) return ok(isThrough);
	const listed = await dispatchEnrolledApps(toZ32Pubky(pubky), dir, key);
	if (listed.isOk() && listed.value.some(isUnnamedApp)) revoking.forEach(id => noteRevoking(pubky, id, false));
	return ok(isThrough);
};

// How long the result of a revocation waits at most for each answer about who manages the pubky.
const ANSWER_TIMEOUT_MS = 5000;
// How long what signs for the pubky waits at most for such a check: native refuses it meanwhile.
const CHECK_TIMEOUT_MS = 30000;
// The pubkys with a check that the result of its revocation no longer waits for. The next one doesn't either.
const slowChecks = new Set<string>();

/** What `answer` gives, or nothing if that takes too long. */
const inTime = <T>(answer: Promise<T>, timeoutMs = ANSWER_TIMEOUT_MS): Promise<T | undefined> => {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const tooLong = new Promise<undefined>(resolve => {
		timer = setTimeout(() => resolve(undefined), timeoutMs);
	});
	return Promise.race([answer, tooLong]).finally(() => clearTimeout(timer));
};

/** Revoke at the Dispatch the enrollments an approval on this device gave the app `clientId`. */
export const revokeDispatchApp = async (
	clientId: string,
	pubky: string,
	secretKey: string,
): Promise<Result<boolean>> => {
	const managed = refuseManagedPubky(pubky);
	if (managed) return err(managed);
	const store = await getStore(false);
	if (store.isErr()) return err(store.error);
	if (!store.value) return ok(false);
	const { value } = store;
	const { dir, key } = value;
	return track(
		(async (): Promise<Result<boolean>> => {
			// Saved before it starts: closing Ring then doesn't take the app's row away. A revocation that
			// can't be saved here still counts.
			recording.add(revocationKey(pubky, clientId));
			noteRevoking(pubky, clientId, true);
			// Only here: the user can approve the app anew while this goes on, which takes it out again.
			const wasNoted = !!revokedApp(pubky, clientId);
			if (!isSurelyAnothers(pubky)) {
				if (!wasNoted) noteRevokedApp(pubky, { clientId, grantIds: [] });
				// Whether the app is up to this Ring.
				askAgain(pubky);
			}
			await flushStore().catch(() => undefined);
			// Native also calls an app revoked when it only dropped a request of it that wasn't signed yet, and
			// another one can have approved that app. One that it lists was signed for.
			const listed = isManagedElsewhere(pubky) && (await dispatchEnrolledApps(toZ32Pubky(pubky), dir, key));
			const wasSigned = listed && listed.isOk() && listed.value.includes(clientId);
			// Without waiting for a call under way: native records it first, and that call grants the app
			// nothing from then on. Only the signer it uses is missing then, so a run sends it once that is
			// free. Also when another revocation that began meanwhile had the signer. Not after a slow check: the
			// next run does then.
			const wasBusy = signerCalls.has(pubky);
			const call = holdTurn(pubky, dispatchRevokeApp(clientId, secretKey, dir, key));
			const turns = signerTurns.get(pubky);
			let revoked = await call.finally(() => recording.delete(revocationKey(pubky, clientId)));
			const isBusy = (wasBusy || signerTurns.get(pubky) !== turns) && !slowChecks.has(pubky);
			if (isBusy && revoked.isErr() && dispatchPending(revoked.error)) {
				// Not by its client ID again: the user may have approved the app anew by then.
				const run = (): Promise<Result<boolean>> => runKept(pubky, secretKey, value);
				const sent = await signing(run, pubky, secretKey, value);
				if (!(await isRevocationOpen(clientId, pubky, value, sent))) revoked = ok(true);
				else if (sent.isErr() && isUpToUser(sent.error)) revoked = err(sent.error);
			} else {
				// In its turn: beside a restore it could read the ID from before that.
				const wentThrough = revoked.isOk() && revoked.value;
				inTurn(pubky, () => rememberInstallId(pubky, secretKey, value, wentThrough)).catch(() => undefined);
			}
			// One still kept is no success: the Dispatch honors the app's certificate until it takes the
			// revocation. The next run sends it, or the user's next try. While another one manages the
			// pubky neither can: the first run after a take-over does. Noted anew: a run that began before it
			// was kept can have called it done.
			noteRevoking(pubky, clientId, revoked.isErr());
			if (revoked.isOk() && revoked.value) noteSignerWorks(pubky);
			if (revoked.isOk() && revoked.value && isUnmanaged(pubky)) {
				// This Ring revoked at the Dispatch, so it manages the pubky: a take-over that had failed got through.
				// The next run finds out the rest.
				if (wasSigned) setNotice(pubky, 'retry');
				// Native doesn't list an app that an interrupted take-over brought, although revoking it finishes that
				// one, nor an app whose revocation was already kept. Who manages the pubky now tells these apart.
				else await noteTakenOverInTime(pubky, secretKey, value);
			}
			if (revoked.isErr() && isSignedElsewhere(revoked.error)) noteStopped(pubky, 'other');
			else if (revoked.isErr() && isRingOutdated(revoked.error)) {
				noteTried(pubky);
				// The sheet says it, unless something else fails after this. A run does then.
				setPubkyDataInStore(pubky, { dispatchKeptAt: Date.now(), dispatchOutdatedTold: undefined });
			} else if (revoked.isErr()) noteKept(pubky, revoked.error);
			if (revoked.isErr() && isRestoreRefused(revoked.error)) noteRestoreRefused(pubky);
			// An earlier try that was kept stays so when this one fails. When another one manages the pubky, the app
			// can have been approved there.
			const isLate =
				revoked.isErr() && !isSignedElsewhere(revoked.error) && (wasNoted || isRevocationKept(revoked.error));
			if (!isLate) forgetRevokedApp(pubky, clientId);
			tellEnded(pubky);
			return revoked;
		})(),
	);
};

/**
 * Whether revoking an app of `pubky` by its client ID ends its access at the Dispatch on every device. This
 * Ring then manages the pubky, as its public record says now, and knows the client ID of every app there. One
 * that managed the pubky before Ring did can be known only by its App ID, and nothing says which app it is.
 */
export const knowsAllApps = async (pubky: string): Promise<boolean> => {
	const store = await getStore(false);
	if (store.isErr() || !store.value || getPubkyDataFromStore(pubky)?.dispatchNotice) return false;
	const { value } = store;
	const publicKey = toZ32Pubky(pubky);
	const [record, kept, listed] = await Promise.all([
		inTime(readDispatchRecord(publicKey)),
		readKeychainEntry({ key: installIdKey(pubky) }),
		// This can find out the name of one.
		track(listEnrolled(publicKey, value)),
	]);
	if (!record || kept.status !== 'found' || kept.value !== record.signerId || listed.isErr()) return false;
	// Native also says so while a restore is unfinished, which can yet bring one.
	const anyUnnamed = await track(dispatchAppEnrolled(UNNAMED_APP, publicKey, value.dir, value.key));
	return anyUnnamed.isOk() && !anyUnnamed.value && !getPubkyDataFromStore(pubky)?.dispatchNotice;
};

/**
 * What is left at the Dispatch of the apps whose grants were revoked, those of the `grants` with the IDs
 * `revoked`. `elsewhere`: another app or phone manages `pubky`, so this Ring has no record of an app approved
 * there, and can't revoke it. `unknown`: Ring can't tell whether an app keeps its access, or who can revoke it.
 * Undefined only when none does, or just the Bitkit on this phone, which manages the pubky itself. The grants
 * tell the App IDs, as every approval grants the app its own record. An app that another grant still connects
 * there doesn't count. Nor do those with the client IDs `known`, unless another one may manage the pubky: native
 * revoked them at the Dispatch, or keeps them for a grant that the user was told of. Of one of the others native
 * may have only `dropped` a request that wasn't signed. Another one can have approved that app, without a grant
 * that tells its App ID.
 */
export const leftAtDispatch = async (
	revoked: string[],
	pubky: string,
	grants: GrantInfo[],
	known: string[],
	dropped = false,
): Promise<'elsewhere' | 'unknown' | undefined> => {
	const isRevoked = (grant: GrantInfo): boolean => revoked.includes(grant.grant_id);
	const appIds = grantedDispatchApps(grants.filter(isRevoked)).filter(appId => {
		const owner = dispatchAppOwner(grants, appId);
		const own = grants.filter(grant => grant.client_id === owner);
		return own.some(isRevoked) && !dispatchAppOwner(own.filter(grant => !isRevoked(grant)), appId);
	});
	if (!appIds.length && !dropped) return undefined;
	const publicKey = toZ32Pubky(pubky);
	const wasBusy = signerCalls.has(pubky);
	const turns = signerTurns.get(pubky);
	const [record, kept, bitkits, bitkitSigners] = await Promise.all([
		inTime(readDispatchRecord(publicKey)),
		readKeychainEntry({ key: installIdKey(pubky) }),
		listBitkitApps(publicKey),
		listBitkitSignerIds(publicKey),
	]);
	const isOwn = !!record && kept.status === 'found' && kept.value === record.signerId;
	// An app in the record that no grant tells can be the one whose request native dropped. Not while this Ring
	// manages the pubky, as nobody else approves an app then.
	const hasUntold = !record || record.appIds.some(appId => !dispatchAppOwner(grants, appId));
	const none = dropped && hasUntold && (!isOwn || isUnmanaged(pubky)) ? 'unknown' : undefined;
	// The one that manages the pubky may have revoked the app already.
	const left = appIds.filter(appId => !record || record.appIds.includes(appId));
	if (!left.length) return none;
	// The record can be older than what native did, or can't be read. That counts unless another one may manage
	// the pubky.
	const isKnown = left.every(appId => known.includes(dispatchAppOwner(grants, appId) ?? ''));
	if (isKnown && (isOwn || (!record && !isUnmanaged(pubky)))) return none;
	// What the user hears of another app or phone doesn't fit the Bitkit on this phone when that is the one that
	// manages the pubky, as it can be while the record, or what that Bitkit signs with, can't be read.
	const isSure = !!record && !!bitkitSigners;
	const isBitkit = !isSure || bitkitSigners.some(id => id.toLowerCase() === record.signerId);
	const ownIds = isBitkit ? bitkits.map(({ appId }) => toZ32AppId(appId)) : [];
	if (left.every(appId => ownIds.includes(appId))) return isSure ? none : 'unknown';
	// Also after a take-over that failed. It may have got through all the same, but nothing revoked the app, and
	// the pubky's page has the button that the user hears of until Ring knows.
	if (!isOwn && isManagedElsewhere(pubky)) return 'elsewhere';
	// Who manages the pubky is open also while its account is lost, and after a call that signs, which can have
	// taken the pubky over since the record was read.
	const isOpen = isUnmanaged(pubky) || wasBusy || signerTurns.get(pubky) !== turns;
	if (isOwn || !record || kept.status === 'error' || isOpen) return 'unknown';
	// The user can manage the pubky here instead, with the button on its page. Until its next run, this Ring may
	// be the one that the record names. That run asks, and the button goes then.
	noteStopped(pubky, 'other', false);
	askAgain(pubky);
	return 'elsewhere';
};

/**
 * The ID, in hex, of the signer that manages `pubky`, as far as Ring can tell in time: the pubky's record names it.
 * While that can't be read, it is the one that the Bitkit on this phone shares.
 */
export const signerNow = async (pubky: string): Promise<string | undefined> => {
	const publicKey = toZ32Pubky(pubky);
	const record = await inTime(readDispatchRecord(publicKey));
	return record?.signerId ?? (await listBitkitSignerIds(publicKey))?.[0]?.toLowerCase();
};

/**
 * A run or a revocation that went through may have finished a take-over that had failed, or the start of a
 * lost account: this install manages `pubky` then, and its page needs no button for that. The signer's ID
 * alone doesn't say so: another one may have taken over since. An answer that `isOld` doesn't count.
 */
const noteTakenOver = async (
	pubky: string,
	secretKey: string,
	store: Store,
	isOld = (): boolean => false,
): Promise<void> => {
	const isSettled = (): boolean => isOld() || !isUnmanaged(pubky);
	if (isSettled()) return;
	const { dir, key } = store;
	const id = await dispatchInstallId(secretKey, dir, key);
	// No signer is here that could manage it.
	if (isSettled() || (id.isOk() && !id.value)) return;
	// Until there is an answer. After a take-over that failed, the next start asks.
	askAgain(pubky);
	if (id.isErr()) return;
	const found = await dispatchRestore(secretKey, dir, key, id.value);
	if (found.isErr() || isSettled()) return;
	const { state, reconnect } = found.value;
	if (state === 'signing') {
		const isIdKept = await rememberInstallId(pubky, secretKey, store, true);
		if (!isSettled()) noteManaged(pubky, reconnect, isIdKept);
	}
	// With `none` this install never managed it, which says nothing new.
	else if (state !== 'none' || isManagedElsewhere(pubky)) noteStopped(pubky, 'other', state !== 'none');
};

/**
 * `noteTakenOver` after a revocation, whose result waits for it 5 seconds at most. So does the next revocation.
 * Other calls that sign wait longer. The answer still counts later, unless such a call came.
 */
const noteTakenOverInTime = async (pubky: string, secretKey: string, store: Store): Promise<void> => {
	// Also when Ring is closed before that has its turn, or it never gets one.
	askAgain(pubky);
	let isLate = false;
	let isAsking = false;
	const isOld = (): boolean => isLate && signerTurns.get(pubky) !== turns;
	const check = inTurn(pubky, async () => {
		if (isLate) return;
		isAsking = true;
		// Native goes on after that, and a wipe waits for it.
		const asked = track(noteTakenOver(pubky, secretKey, store, isOld));
		await inTime(asked, CHECK_TIMEOUT_MS).finally(() => {
			isAsking = false;
			slowChecks.delete(pubky);
		});
	});
	const turns = signerTurns.get(pubky);
	// The time it waits for its turn counts, too.
	await inTime(check).catch(() => undefined);
	isLate = true;
	if (isAsking) slowChecks.add(pubky);
};

/** Whether an approval or a revocation may still be kept that the user hasn't heard needs an update of Ring. */
const isAnyUntold = (pubky: string): boolean => {
	const { dispatchEnded, dispatchKeptAt, dispatchOutdatedTold, dispatchRevoking } =
		getPubkyDataFromStore(pubky) ?? {};
	// An approval that ended for that reason counts, too.
	if (Object.values(dispatchEnded ?? {}).some(isOutdatedReason)) return true;
	// A run found so before, and it couldn't be shown then.
	if (dispatchOutdatedTold === false) return true;
	if (dispatchKeptAt === undefined || dispatchOutdatedTold) return false;
	return isWithin(HOUR_MS, dispatchKeptAt) || !!dispatchRevoking?.length;
};

/** Say that what was kept needs an update of Ring: only once, as every run fails until then. */
const tellOutdated = (pubky: string): void =>
	whenFree(() => {
		if (!isAnyUntold(pubky)) return;
		tell(pubky, new Error(i18n.t('auth.dispatchOutdated')), {}, () => {
			noteOutdatedTold(pubky);
			forgetEnded(pubky, (_, reason) => isOutdatedReason(reason));
		});
		tellOutdated(pubky);
	});

/** A run found that what is kept needs an update of Ring. */
const noteOutdated = (pubky: string): void => {
	// While Ring isn't updated, no other run has to come before an approval that is open.
	noteTried(pubky);
	// Else its hour could be over before the user can see it.
	if (isAnyUntold(pubky)) setPubkyDataInStore(pubky, { dispatchOutdatedTold: false });
	tellOutdated(pubky);
};

const runSigner = async (pubky: string, secretKey: string): Promise<Result<boolean>> => {
	let stopped: Error | undefined;
	if (isToAskAgain(pubky)) {
		const restored = await restoreDispatch(pubky, secretKey);
		if (restored.isErr()) {
			if (isRingOutdated(restored.error)) noteOutdated(pubky);
			// These two are answers, and only a run names the approvals that ended with that.
			if (!isSignedElsewhere(restored.error) && !isAccountLost(restored.error)) return err(restored.error);
			stopped = restored.error;
		}
	}
	const store = await getStore(false);
	if (store.isErr()) return err(store.error);
	if (!store.value) return ok(true);
	const { value } = store;
	const run = async (): Promise<Result<boolean>> => {
		const done = await runKept(pubky, secretKey, value);
		if (done.isErr()) return done;
		if (stopped) return err(stopped);
		// The text of those whose hour was over doesn't depend on the answer.
		if (Object.values(getPubkyDataFromStore(pubky)?.dispatchEnded ?? {}).every(reason => !reason)) tellEnded(pubky);
		await noteTakenOver(pubky, secretKey, value).catch(() => undefined);
		return done;
	};
	const resumed = await signing(run, pubky, secretKey, value);
	// First, as it is also why the approvals ended then.
	if (resumed.isErr() && isRingOutdated(resumed.error)) noteOutdated(pubky);
	// Ring was updated before the user could see that it had to be.
	else if (resumed.isOk() && getPubkyDataFromStore(pubky)?.dispatchOutdatedTold === false)
		setPubkyDataInStore(pubky, { dispatchOutdatedTold: undefined });
	// Only now is it noted who manages the pubky, which the texts are about.
	tellEnded(pubky);
	// A lost account stays lost until the user acts, and no run has to find that out again at once.
	if (resumed.isOk() ? resumed.value : isAccountLost(resumed.error)) resumedAt.set(pubky, Date.now());
	return resumed;
};

// The run under way for each pubky, also while it waits for its turn.
const runs = new Map<string, Promise<Result<boolean>>>();
// How many ended for each pubky.
const endedRuns = new Map<string, number>();
/** How many runs ended for `pubky`: those that end after this was asked count for `resumeDispatchIfDue`. */
export const endedDispatchRuns = (pubky: string): number => endedRuns.get(pubky) ?? 0;

/**
 * Finish what an earlier failure interrupted, a restore or approvals, and run the signer's periodic
 * work. Does nothing on a device that never approved a Dispatch enrollment, nor for an identity
 * another app manages. A call during a run takes its result, also a failure: an approval would have to
 * wait for a second one, too. Returns whether nothing has to wait for another run.
 */
export const resumeDispatch = async (pubky: string, secretKey: string): Promise<Result<boolean>> => {
	if (refuseManagedPubky(pubky)) return ok(true);
	// Waits for a take-over or a restore under way too: the signer isn't settled before. A run under way
	// is past that, and does its own restore.
	if (isTakeOverOpen(pubky) || (restores.has(pubky) && !runs.has(pubky))) {
		const taken = await finishTakeOver(pubky, secretKey);
		if (taken.isErr()) return err(taken.error);
	}
	const run =
		runs.get(pubky) ??
		runSigner(pubky, secretKey).finally(() => {
			runs.delete(pubky);
			endedRuns.set(pubky, endedDispatchRuns(pubky) + 1);
		});
	runs.set(pubky, run);
	return run;
};

const HOUR_MS = 60 * 60 * 1000;
// For a run that doesn't wait for the hour: going to an app in the list and back starts none.
const SHORT_PAUSE_MS = 15 * 1000;

// A time ahead, after the clock was set back, doesn't count.
const isWithin = (pauseMs: number, time: number | undefined): boolean =>
	time !== undefined && time <= Date.now() && Date.now() - time < pauseMs;

const isResumeDue = (pubky: string, isListShown: boolean): boolean => {
	const data = getPubkyDataFromStore(pubky);
	if (!data || refuseManagedPubky(pubky)) return false;
	// Another app or phone manages it, or a take-over is open: only the user, or the start, goes on.
	if (isUpToAnother(pubky)) return false;
	const isKept = isWithin(HOUR_MS, data.dispatchKeptAt);
	const ranAt = resumedAt.get(pubky);
	// An open approval would have to wait for it. One that goes through has its own run after it, and one
	// that was kept needs a run, although its request stays open after the failure. Not when a run went
	// through since: then the open one is most likely another.
	if (!(isKept && data.dispatchKeptUntried) && [...turnWatchers.values()].includes(pubky)) return false;
	if (isListShown) return !isWithin(SHORT_PAUSE_MS, ranAt);
	// `retry`: that run went through, but the signer's new ID, for one, couldn't be saved. With the others it
	// couldn't find out whether this Ring manages the pubky now.
	const isOpen = data.dispatchNotice === 'retry' || isUnmanaged(pubky);
	const pauseMs = isOpen ? SHORT_PAUSE_MS : HOUR_MS;
	// What was kept is tried each time, as an approval expires after an hour. A run that went through
	// may have left it open. With a lost account none can go through.
	const isTried = data.dispatchNotice === 'lost' && !data.dispatchKeptUntried;
	return (isKept && !isTried) || !isWithin(pauseMs, ranAt);
};

/**
 * `resumeDispatch` without the user asking for anything: at most once an hour after a run that went
 * through, unless an approval or a revocation was kept within the hour, and never a take-over.
 * Sooner while the list of the pubky's apps is shown (`isListShown`), as a run finds those that left,
 * and while it is still open who manages the pubky.
 * A run that ended since there were `ended` counts, also when it failed.
 * `readKey` is called only when there may be something to do. Returns whether there was a run: also one
 * that failed may have dropped an app that left.
 */
export const resumeDispatchIfDue = async (
	pubky: string,
	readKey: (pubky: string) => Promise<Result<string>>,
	isListShown = false,
	ended = endedDispatchRuns(pubky),
): Promise<boolean> => {
	// One that ended since counts, also when it failed: nothing is read or unlocked for another. One that
	// went through makes the next not due, but the caller has yet to hear of it.
	const isEnded = (): boolean => endedDispatchRuns(pubky) !== ended;
	if (isEnded()) return true;
	if (!isResumeDue(pubky, isListShown)) return false;
	const store = await getStore(false);
	if (store.isErr()) return false;
	// Nothing is kept without one. Who manages the pubky is still to be checked.
	if (!store.value && !getPubkyDataFromStore(pubky)?.dispatchNoticeUnchecked) return false;
	const secretKey = await readKey(pubky);
	if (secretKey.isErr()) return false;
	// An approval or a take-over the user started meanwhile counts. A run under way is shared below: who
	// waited for one that fails would start another.
	if (!runs.has(pubky)) await signerCalls.get(pubky);
	// Once more: else who read the key more slowly would start another.
	if (isEnded()) return true;
	if (!isResumeDue(pubky, isListShown)) return false;
	await resumeDispatch(pubky, secretKey.value);
	return true;
};
