import { Alert, AppState } from 'react-native';
import type { Dispatch } from 'redux';
import type { Result } from '@synonymdev/result';
import i18n from '../i18n';
import { isSheetOpen } from '../sheets/sheetNavigation.tsx';
import { getDeepLink } from '../store/selectors/pubkySelectors.ts';
import { addProcessing, removeProcessing } from '../store/slices/pubkysSlice.ts';
import type { ISetPubkyData } from '../types/pubky.ts';
import { refreshAuthorizedGrants, showChangedApps } from './authorizedGrants.ts';
import { isConsentSheetInFront } from './consentSheet.ts';
import { DeviceAuthError, requireDeviceAuthentication } from './deviceAuth.ts';
import {
	endedDispatchRuns,
	enrolledDispatchApps,
	noteStopped,
	restoreDispatch,
	resumeDispatch,
	resumeDispatchIfDue,
	settledRevocations,
	showResult,
	signerNow,
	tellEnded,
	toastTime,
	untoldReconnects,
	whenFree,
	type AppsToLose,
	type ManageRequest,
} from './dispatch.ts';
import { readDispatchRecord } from './dispatchRecord.ts';
import { toZ32Pubky } from './expectedSigner.ts';
import { checkNetworkConnection } from './helpers.ts';
import { getPubkySigningKey, ownExternalPubky, truncatePubky } from './pubky.ts';
import { getPubkyDisplayName } from './pubkyNames.ts';
import { escapeGrantText } from './sessionDisplay.ts';
import { listBitkitSignerIds } from './sharedPubky.ts';
import {
	canManagePubkyGrantsFromStore,
	flushStore,
	getAllPubkysFromStore,
	getStore,
	setPubkyDataInStore,
} from './store-helpers.ts';

/**
 * Whether the Bitkit on this phone manages `pubky`: the pubky's record names the signer ID that
 * Bitkit shares. Another phone, being offline and anything unreadable count as no.
 */
const isManagedByBitkit = async (pubky: string): Promise<boolean> => {
	const publicKey = toZ32Pubky(pubky);
	const signerIds = await listBitkitSignerIds(publicKey);
	if (!signerIds?.length) return false;
	const record = await readDispatchRecord(publicKey);
	return !!record && signerIds.some(id => id.toLowerCase() === record.signerId);
};

const canAskAbout = (pubky: string): boolean => {
	const data = getAllPubkysFromStore()[pubky];
	return !!data && !data.manageInRingAsked;
};

/** A pubky that Bitkit manages, made there or in Ring, and the user wasn't asked about yet. */
export const findPubkyToAskAbout = async (): Promise<string | undefined> => {
	for (const pubky of Object.keys(getAllPubkysFromStore())) {
		if (!canAskAbout(pubky) || !(await isManagedByBitkit(pubky))) continue;
		// Deleted, or taken over from its page, meanwhile.
		if (!canAskAbout(pubky)) continue;
		// Its page offers the button from now on, whatever the answer. Not when something is noted already: a run may
		// still have to ask who manages the pubky, and this record doesn't settle that. One made in Bitkit has the
		// button anyway.
		const { dispatchNotice, sourceApp } = getAllPubkysFromStore()[pubky];
		if (!dispatchNotice && !sourceApp) noteStopped(pubky, 'other', false);
		return pubky;
	}
	return undefined;
};

// The pubkys a tap on "Manage in Ring" is being carried out for.
const managing = new Set<string>();

/** Send the revocations kept while another one managed `pubky`, then load its apps without them. */
const sendKept = async (pubky: string, secretKey: string, dispatch: Dispatch): Promise<void> => {
	await resumeDispatch(pubky, secretKey).catch(() => undefined);
	if (canManagePubkyGrantsFromStore(pubky)) await refreshAuthorizedGrants({ pubky, dispatch, forceReload: true });
};

// Whether the question or the notice below is open, or the question about Bitkit. One at a time: on Android another
// alert takes the place of the one before, which the user may not have read yet.
let hasAlert = false;
/** Note that one of them opens. Returns what to call when it is closed: only the first time counts. */
export const holdAlert = (onClose?: () => void): (() => void) => {
	hasAlert = true;
	let isClosed = false;
	return () => {
		if (isClosed) return;
		isClosed = true;
		hasAlert = false;
		onClose?.();
	};
};
/** Whether an alert can come now: never over a request another app sent meanwhile, nor unseen. */
export const isFree = (): boolean =>
	!hasAlert && AppState.currentState === 'active' && !getDeepLink(getStore()) && !isConsentSheetInFront();

/**
 * Whether the user agrees that the apps in `lost` are disconnected. Only the button that says so is a yes. Fails
 * like the request itself when Ring can't ask.
 */
const agreesToLose = async (pubky: string, lost: string[]): Promise<boolean> => {
	const data = getAllPubkysFromStore()[pubky];
	if (!data || !isFree() || isSheetOpen()) throw new Error(i18n.t('manageInRing.failed'));
	const close = holdAlert();
	const answer = new Promise<boolean>(resolve => {
		Alert.alert(
			getPubkyDisplayName(data),
			i18n.t('manageInRing.losesApps', { count: lost.length, apps: lost.map(escapeGrantText).join(', ') }),
			[
				{ text: i18n.t('manageInRing.later'), style: 'cancel', onPress: () => resolve(false) },
				{ text: i18n.t('manageInRing.confirm'), onPress: () => resolve(true) },
			],
			// Android: the back button, or another alert that takes its place.
			{ cancelable: true, onDismiss: () => resolve(false) },
		);
	});
	return answer.finally(close);
};

/** Whether the user has yet to hear of apps that a lost account of these pubkys didn't keep. */
export const hasUntoldReconnects = (pubkys: Record<string, ISetPubkyData>): boolean =>
	Object.values(pubkys).some(data => untoldReconnects(data).length > 0);

/**
 * Say once which apps couldn't be kept when the user had a lost account started again. For the screen that is
 * open. Returns whether it did: not while something else is, and then the next time will do.
 */
export const tellReconnects = (onClose?: () => void): boolean => {
	if (!isFree()) return false;
	const untold = Object.entries(getAllPubkysFromStore()).map(([pubky, data]) => ({
		pubky,
		apps: untoldReconnects(data),
	}));
	const first = untold.find(({ apps }) => apps.length);
	if (!first) return false;
	const { pubky, apps } = first;
	const close = holdAlert(onClose);
	Alert.alert(
		i18n.t('manageInRing.reconnectTitle'),
		i18n.t('manageInRing.reconnect', { count: apps.length, apps: apps.map(escapeGrantText).join(', ') }),
		[{ text: i18n.t('common.ok'), onPress: close }],
		// Android, when another alert takes its place.
		{ onDismiss: close },
	);
	// Only now, and saved at once: closed before it was shown, Ring says it the next time.
	setPubkyDataInStore(pubky, { dispatchReconnectUntold: undefined });
	flushStore().catch(() => undefined);
	return true;
};

/**
 * Carry out the `request`, or return what the user has to agree to lose first. Reads the key itself, so that none
 * is kept while they are asked.
 */
const carryOut = async (
	pubky: string,
	dispatch: Dispatch,
	request: ManageRequest,
	readKey: (pubky: string) => Promise<Result<string>>,
	confirmed?: string,
): Promise<AppsToLose | undefined> => {
	const secretKey = await readKey(pubky);
	if (secretKey.isErr()) throw secretKey.error;
	const managed = await restoreDispatch(pubky, secretKey.value, request, confirmed);
	if (managed.isErr()) throw managed.error;
	if (!managed.value) sendKept(pubky, secretKey.value, dispatch).catch(() => undefined);
	return managed.value;
};

// The failures that wait for Ring, the newest of each pubky, and what listens for it while there are any.
const heldFailures = new Map<string, Error>();
let heldListener: { remove: () => void } | undefined;

/** Whether a toast would come unseen, or on a consent sheet, which is where Android draws it then. */
const isAway = (): boolean => AppState.currentState !== 'active' || isConsentSheetInFront();

const showError = (title: string, reason: Error): void =>
	showResult({ type: 'error', title, description: reason.message, ...toastTime(reason) });

/** Say the failure held for `pubky` once no other message is on the screen. Held on if Ring isn't in front then. */
const sayHeld = (pubky: string): void =>
	whenFree(() => {
		const reason = heldFailures.get(pubky);
		if (!reason || isAway()) return;
		heldFailures.delete(pubky);
		const data = getAllPubkysFromStore()[pubky];
		// Deleted meanwhile.
		if (data) showError(getPubkyDisplayName(data), reason);
	});

/**
 * Show why managing `pubky` failed. On a consent sheet it would read as a failure of the sheet's request, so it
 * waits for Ring then, as it does while Ring isn't in front. The title names the pubky after such a wait, and
 * beside another app's request that is open in Ring, whose link is gone once its sheet is open.
 */
const showFailure = (pubky: string, reason: Error): void => {
	if (!isAway()) {
		const data = getDeepLink(getStore()) || isSheetOpen() ? getAllPubkysFromStore()[pubky] : undefined;
		return showError(data ? getPubkyDisplayName(data) : i18n.t('common.error'), reason);
	}
	heldFailures.set(pubky, reason);
	heldListener ??= AppState.addEventListener('change', () => {
		if (!isAway()) [...heldFailures.keys()].forEach(sayHeld);
		if (heldFailures.size) return;
		heldListener?.remove();
		heldListener = undefined;
	});
};

/** The app that `pubky` was made in, while Ring only uses it from there. */
const sourceAppOf = (pubky: string): string | undefined => getAllPubkysFromStore()[pubky]?.sourceApp;

/**
 * Have this Ring manage `pubky` instead of the app or phone that does now, or only `start` its account again
 * when the Dispatch lost it: the `request` is what the button said that the user tapped. Only ever called for
 * their own tap. A failure is shown, and the pubky's page keeps a button.
 *
 * One made in Bitkit becomes Ring's own first. Until then nothing about it changes.
 *
 * Asks first when a completed check shows that apps would be disconnected.
 */
export const manageInRing = async (
	pubky: string,
	dispatch: Dispatch,
	request: ManageRequest = 'takeOver',
): Promise<void> => {
	if (managing.has(pubky)) return;
	managing.add(pubky);
	// What an earlier try came to no longer counts.
	heldFailures.delete(pubky);
	// The question whether Ring should manage it instead of Bitkit is settled then. A lost account has nothing to do with it.
	if (request === 'takeOver' && !sourceAppOf(pubky)) setPubkyDataInStore(pubky, { manageInRingAsked: true });
	dispatch(addProcessing({ pubky }));
	const signer = request === 'takeOver' ? signerNow(pubky) : undefined;
	try {
		await requireDeviceAuthentication(i18n.t('deviceAuth.authorize', { pubky: truncatePubky(pubky) }));
		// Going on after an interruption takes the place of nobody else.
		const dispatchTakeOverFrom = await signer;
		let toLose = await carryOut(pubky, dispatch, request, async () => {
			const sourceApp = sourceAppOf(pubky);
			if (sourceApp) return ownExternalPubky(pubky, sourceApp, dispatchTakeOverFrom, dispatch);
			const secretKey = await getPubkySigningKey(pubky);
			if (signer && secretKey.isOk()) setPubkyDataInStore(pubky, { dispatchTakeOverFrom });
			return secretKey;
		});
		// Asked anew when that changed meanwhile: a yes is only for what was shown.
		while (toLose && (await agreesToLose(pubky, toLose.lost))) {
			toLose = await carryOut(pubky, dispatch, request, getPubkySigningKey, toLose.survey);
		}
	} catch (error) {
		if (error instanceof DeviceAuthError && error.code === 'cancelled') return;
		const reason = error instanceof Error ? error : new Error(i18n.t('manageInRing.failed'));
		showFailure(pubky, reason);
	} finally {
		managing.delete(pubky);
		dispatch(removeProcessing({ pubky }));
	}
};

/**
 * At the start: go on, once, with what the user asked for and a failure or closing the app stopped.
 * A start without a connection leaves it for a later one.
 */
export const finishManageInRing = async (dispatch: Dispatch): Promise<void> => {
	const stopped = Object.entries(getAllPubkysFromStore())
		.filter(([, { dispatchNotice, sourceApp }]) => dispatchNotice === 'takeover-failed' && !sourceApp)
		.map(([pubky]) => pubky);
	if (!stopped.length) return;
	if (!(await checkNetworkConnection({ displayToastIfOnline: false, displayToastIfOffline: false }))) return;
	for (const pubky of stopped) {
		const secretKey = await getPubkySigningKey(pubky);
		if (secretKey.isErr()) continue;
		await resumeDispatch(pubky, secretKey.value).catch(() => undefined);
		showChangedApps(pubky, dispatch).catch(() => undefined);
	}
};

/** The periodic work for `pubky`, when it is due. Native lists an app that left by itself until then. */
const resumeDue = async (pubky: string, dispatch: Dispatch, ended: number): Promise<void> => {
	const isRun = await resumeDispatchIfDue(pubky, getPubkySigningKey, false, ended);
	// What a revoked app gave itself may still have to go, when that failed after an earlier run.
	if (isRun || settledRevocations(pubky).length) showChangedApps(pubky, dispatch).catch(() => undefined);
};

/**
 * Load the list of `pubky`'s apps that is shown. One that this Ring manages may have left by itself,
 * for example because the user unlinked the pubky in it: a run finds that, and the list shows it.
 */
export const loadShownApps = async (pubky: string, dispatch: Dispatch): Promise<void> => {
	// A return to Ring starts a run, too: one that fails before the list is here isn't tried again at once.
	const ended = endedDispatchRuns(pubky);
	const listed = await refreshAuthorizedGrants({ pubky, dispatch, forceReload: true });
	if (listed.isErr()) return;
	const { apps } = await enrolledDispatchApps(pubky);
	// None is left for a run to drop, unless one that ended meanwhile dropped the last: the list may have it.
	if (!apps.length && endedDispatchRuns(pubky) === ended) return;
	if (!(await resumeDispatchIfDue(pubky, getPubkySigningKey, true, ended))) return;
	await showChangedApps(pubky, dispatch);
};

// Whether the last run was left out because the phone was offline.
let skippedOffline = false;

const resumeAllDue = async (dispatch: Dispatch): Promise<void> => {
	// What Ring was closed before it could say needs neither the network nor a run.
	Object.keys(getAllPubkysFromStore()).forEach(pubky => tellEnded(pubky));
	// The list that is shown starts a run, too: one that fails before the pubky's turn isn't tried again at once.
	const pubkys = Object.keys(getAllPubkysFromStore()).map(pubky => ({ pubky, ended: endedDispatchRuns(pubky) }));
	const options = { displayToastIfOnline: false, displayToastIfOffline: false };
	skippedOffline = !(await checkNetworkConnection(options).catch(() => false));
	if (skippedOffline) return;
	for (const { pubky, ended } of pubkys) {
		await resumeDue(pubky, dispatch, ended).catch(() => undefined);
	}
};

let resumingAll: Promise<void> | undefined;
// Whether Ring was opened again during the run.
let isAskedAgain = false;

/**
 * When Ring is opened: run the periodic work of the signers this Ring has, one pubky after the
 * other. Shows only that an approval that was kept ended, or that Ring needs an update for what was
 * kept. A call during a run has it go around once more, for what failed before.
 */
export const resumeAllDispatch = (dispatch: Dispatch): Promise<void> => {
	isAskedAgain = !!resumingAll;
	resumingAll ??= (async (): Promise<void> => {
		try {
			do {
				isAskedAgain = false;
				await resumeAllDue(dispatch).catch(() => undefined);
			} while (isAskedAgain);
		} finally {
			resumingAll = undefined;
		}
	})();
	return resumingAll;
};

/**
 * When the phone is connected again: make up for the run left out while it was offline. Right after a
 * return to Ring the connection can still be reported as missing.
 */
export const resumeSkippedDispatch = async (dispatch: Dispatch): Promise<void> => {
	// A run that still looks for the connection can yet be left out.
	await resumingAll;
	if (skippedOffline) await resumeAllDispatch(dispatch);
};
