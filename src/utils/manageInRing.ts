import { Buffer } from 'buffer';
import { get } from '@synonymdev/react-native-pubky';
import type { Dispatch } from 'redux';
import i18n from '../i18n';
import { base64UrlDecode } from '../passkey/envelope.ts';
import { addProcessing, removeProcessing } from '../store/slices/pubkysSlice.ts';
import { refreshAuthorizedGrants, showChangedApps } from './authorizedGrants.ts';
import { DeviceAuthError, requireDeviceAuthentication } from './deviceAuth.ts';
import {
	endedDispatchRuns,
	enrolledDispatchApps,
	restoreDispatch,
	resumeDispatch,
	resumeDispatchIfDue,
} from './dispatch.ts';
import { toZ32Pubky } from './expectedSigner.ts';
import { checkNetworkConnection } from './helpers.ts';
import { getPubkySigningKey, truncatePubky } from './pubky.ts';
import { listBitkitSignerIds } from './sharedPubky.ts';
import { canManagePubkyGrantsFromStore, getAllPubkysFromStore, setPubkyDataInStore } from './store-helpers.ts';
import { showToast } from './toast.ts';

/** The ID, in hex, of the signer that the pubky's public Dispatch record names now. */
const readSignerId = async (publicKey: string): Promise<string | undefined> => {
	const file = await get(`pubky://${publicKey}/pub/pubky-dispatch/v1/identity.json`);
	if (file.isErr()) return undefined;
	try {
		const { body } = JSON.parse(file.value);
		const { signer } = JSON.parse(Buffer.from(base64UrlDecode(body)).toString('utf8'));
		return Buffer.from(base64UrlDecode(signer)).toString('hex');
	} catch {
		return undefined;
	}
};

/**
 * Whether the Bitkit on this phone manages `pubky`: the pubky's record names the signer ID that
 * Bitkit shares. Another phone, being offline and anything unreadable count as no.
 */
const isManagedByBitkit = async (pubky: string): Promise<boolean> => {
	const publicKey = toZ32Pubky(pubky);
	const signerIds = await listBitkitSignerIds(publicKey);
	if (signerIds.length === 0) return false;
	const signerId = await readSignerId(publicKey);
	return signerId !== undefined && signerIds.some(id => id.toLowerCase() === signerId);
};

/** Only Ring's own pubkys: one made in Bitkit stays with Bitkit. */
const canAskAbout = (pubky: string): boolean => {
	const data = getAllPubkysFromStore()[pubky];
	return !!data && !data.sourceApp && !data.manageInRingAsked;
};

/** A pubky of Ring that Bitkit manages and the user wasn't asked about yet. */
export const findPubkyToAskAbout = async (): Promise<string | undefined> => {
	for (const pubky of Object.keys(getAllPubkysFromStore())) {
		if (!canAskAbout(pubky) || !(await isManagedByBitkit(pubky))) continue;
		// Deleted, or taken over from its page, meanwhile.
		if (!canAskAbout(pubky)) continue;
		// Its page offers the button from now on, whatever the answer.
		setPubkyDataInStore(pubky, { dispatchNotice: 'other' });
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

/**
 * Have this Ring manage `pubky` instead of the app or phone that does now, or start its account again
 * when the Dispatch lost it: native finds out which. Only ever called for the user's own tap. A
 * failure is shown, and the pubky's page keeps the button.
 */
export const manageInRing = async (pubky: string, dispatch: Dispatch): Promise<void> => {
	if (managing.has(pubky)) return;
	managing.add(pubky);
	setPubkyDataInStore(pubky, { manageInRingAsked: true });
	dispatch(addProcessing({ pubky }));
	try {
		await requireDeviceAuthentication(i18n.t('deviceAuth.authorize', { pubky: truncatePubky(pubky) }));
		const secretKey = await getPubkySigningKey(pubky);
		if (secretKey.isErr()) throw secretKey.error;
		const managed = await restoreDispatch(pubky, secretKey.value, true);
		if (managed.isErr()) throw managed.error;
		sendKept(pubky, secretKey.value, dispatch).catch(() => undefined);
	} catch (error) {
		if (error instanceof DeviceAuthError && error.code === 'cancelled') return;
		showToast({
			type: 'error',
			title: i18n.t('common.error'),
			description: error instanceof Error ? error.message : i18n.t('manageInRing.failed'),
		});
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
		.filter(([, { dispatchNotice }]) => dispatchNotice === 'takeover-failed')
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
	if (!(await resumeDispatchIfDue(pubky, getPubkySigningKey, false, ended))) return;
	showChangedApps(pubky, dispatch).catch(() => undefined);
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
	if (!apps.length || !(await resumeDispatchIfDue(pubky, getPubkySigningKey, true, ended))) return;
	await showChangedApps(pubky, dispatch);
};

// Whether the last run was left out because the phone was offline.
let skippedOffline = false;

const resumeAllDue = async (dispatch: Dispatch): Promise<void> => {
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
