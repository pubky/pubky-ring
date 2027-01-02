import { normalizeHomeserver } from './homeservers';
import { HomeserverChangedError } from './homeserverChangedError';
import { ClockOffError, isClockOffError, withClockText } from './clockError';
import { NoAccountError, isNoAccountResponse } from './noAccountError';
import { resolveHomeserver } from './resolveHomeserver';
import { AppState, Platform } from 'react-native';
import {
	assertNotAborted,
	DeviceAuthError,
	isDeviceAuthPromptActive,
	isDeviceAuthRequired,
	requireDeviceAuthentication,
	waitForActiveRequest,
	waitForRequestOrAbort,
} from './deviceAuth';
import {
	signUp,
	signIn as nativeSignIn,
	signOut,
	getPublicKeyFromSecretKey,
	getSignupToken as _getSignupToken,
	republishHomeserver as _republishHomeserver,
	getHomeserver,
	get,
	auth,
	authWithCapabilities,
	generateMnemonicPhraseAndKeypair,
	mnemonicPhraseToKeypair,
	type PubkyErrorKind,
	type SessionInfo,
} from '@synonymdev/react-native-pubky';
import * as ReactNativePubky from '@synonymdev/react-native-pubky';
import {
	getKeychainWipeEpoch,
	isKeychainWipeActiveOrCompleted,
	savePubkySecrets,
	resetPubkyKeychainData,
	getPubkySigningSecret,
	getPubkyKeychainData,
	setSessionSecret,
	getSessionSecret,
	resetSessionSecret,
	listStoredSessionIds,
	resetPubkySessionSecrets,
} from './keychain';
import { Dispatch } from 'redux';
import {
	addProcessing,
	addPubky,
	addSession,
	removeProcessing,
	removePubky,
	addSessionToClear,
	removeSessionToClear,
	removeSession,
	setHomeserver,
	setPubkyData,
	setSignedUp,
} from '../store/slices/pubkysSlice';
import { Result, err, ok } from '@synonymdev/result';
import { v5 as uuid } from 'uuid';
import { defaultProfile, defaultPubkyState } from '../store/shapes/pubky';
import { checkNetworkConnection } from './helpers.ts';
import { showToast } from './toast';
import { getErrorMessage } from './errorHandler.ts';
import {
	flushStore,
	getAllPubkysFromStore,
	getPubkyDataFromStore,
	getSessionsToClearFromStore,
	setPubkyDataInStore,
} from './store-helpers.ts';
import { EBackupPreference, GrantInfo, IKeychainData, PubkySession, TProfile } from '../types/pubky.ts';
import type { Pubky, SessionToClear, TPubkys } from '../types/pubky.ts';
import {
	DEFAULT_HOMESERVER,
	PRODUCTION_APP_HOST,
	PRODUCTION_HOMESERVER,
	SIGNER_CLIENT_ID,
	STAGING_APP_HOST,
	STAGING_HOMESERVER,
} from './constants.ts';
import { appApplicationId } from './appInfo.ts';
import {
	allowRevokedApp,
	approveDispatchEnrollment,
	type DispatchEnrollmentReview,
	dispatchTurn,
	isClockOff,
	isDispatchAppEnrolled,
	isDispatchEnrollmentUrl,
	isRevocationKept,
	isRingOutdated,
	isSignedElsewhere,
	isSignerBusy,
	openDispatchStore,
	refuseManagedPubky,
	restoreDispatch,
	resumeDispatch,
	revokeDispatchApp,
} from './dispatch.ts';
import { isDirect } from './grantOrder.ts';
import { decodeQueryComponent, encodedQueryValues, requestQueryOf } from './requestQuery.ts';
import {
	getExternalSecretKey,
	listExternalPubkys,
	publishOwnedPubky,
	unpublishOwnedPubky,
} from './sharedPubky.ts';
import i18n from '../i18n';
import {
	isDefaultPubkyName,
	nextDefaultPubkyName,
	nextExternalPubkyName,
	usableProfileName,
} from './pubkyNames.ts';

type GrantManagementBindings = {
	listGrants?: (sessionSecret: string) => Promise<Result<GrantInfo[]>>;
	revokeGrant?: (sessionSecret: string, grantId: string) => Promise<Result<string>>;
};

const grantManagementBindings = ReactNativePubky as typeof ReactNativePubky & GrantManagementBindings;

const grantManagementUnavailable = (method: keyof GrantManagementBindings): string => {
	console.error(`@synonymdev/react-native-pubky does not expose ${method}`);
	return i18n.t('pubkyErrors.unexpectedError');
};

const listGrants = async (sessionSecret: string): Promise<Result<GrantInfo[]>> => {
	if (!grantManagementBindings.listGrants) return err(grantManagementUnavailable('listGrants'));
	return withClockText(await grantManagementBindings.listGrants(sessionSecret));
};

const revokeGrant = async (sessionSecret: string, grantId: string): Promise<Result<string>> => {
	if (!grantManagementBindings.revokeGrant) return err(grantManagementUnavailable('revokeGrant'));
	return withClockText(await grantManagementBindings.revokeGrant(sessionSecret, grantId));
};

const omitLocalGrants = (grants: GrantInfo[], localGrantIds: string[]): GrantInfo[] => {
	const knownGrantIds = new Set(localGrantIds);
	return grants.filter(grant => !knownGrantIds.has(grant.grant_id));
};

// The Dispatch signer signs in with access to everything, for the time of one call.
const SIGNER_CAPABILITIES = '/:rw';
// Far longer than one takes. Another phone with this pubky may be in one, too.
const SIGNER_CALL_SECONDS = 10 * 60;

/**
 * Leave out the Dispatch signer's sign-ins, as they are no app, and end what a call left behind because
 * Ring went to the background or was closed during it.
 */
const omitSignerGrants = (grants: GrantInfo[], pubky: string, sessionSecret: string): GrantInfo[] => {
	// The holder of a parent grant gives its own apps any client ID.
	const isSigners = (grant: GrantInfo): boolean =>
		isDirect(grant) && grant.client_id === SIGNER_CLIENT_ID && grant.capabilities === SIGNER_CAPABILITIES;
	const unusedSince = Date.now() / 1000 - SIGNER_CALL_SECONDS;
	for (const grant of grants) {
		if (!isSigners(grant) || grant.issued_at > unusedSince || isSignerBusy(pubky)) continue;
		// If this fails, the next time the list is loaded does it.
		revokeGrant(sessionSecret, grant.grant_id).catch(() => undefined);
	}
	return grants.filter(grant => !isSigners(grant));
};

// Stable UUID v5 namespace for deriving local session ids from homeserver session tokens.
const SESSION_ID_NAMESPACE = '4dd6b3f6-1ef1-4e8a-9a7b-4bbdb8b69785';

export type RepublishAllHomeserverRecordsSummary = {
	total: number;
	succeeded: number;
	failed: number;
	skipped: number;
};

export type AuthorizedGrants = {
	grants: GrantInfo[];
	sessionId: string;
};

export type HomeserverSignOutResult = { homeserver: string; cleanupPending: boolean };

// Serialize refresh and sign-out through every native/Keychain await for the same pubky.
const homeserverOperations = new Map<string, Promise<void>>();
const pendingSignOuts = new Map<string, Promise<Result<HomeserverSignOutResult>>>();
const withHomeserverOperation = async <T>(pubky: string, operation: () => Promise<T>): Promise<T> => {
	const previous = homeserverOperations.get(pubky);
	let release!: () => void;
	const current = new Promise<void>(resolve => {
		release = resolve;
	});
	homeserverOperations.set(pubky, current);
	try {
		await previous;
		return await operation();
	} finally {
		release();
		if (homeserverOperations.get(pubky) === current) homeserverOperations.delete(pubky);
	}
};

const revokeUnsavedHomeserverSession = async (sessionToken: string): Promise<Result<string>> => {
	let signOutRes: Result<string>;
	try {
		signOutRes = await signOut(sessionToken);
	} catch (error) {
		signOutRes = err(getErrorMessage(error, i18n.t('errors.unknownError')));
	}
	if (signOutRes.isErr()) {
		console.error('Failed to revoke unsaved homeserver session', signOutRes.error.message);
	}
	return signOutRes;
};

/** Notes the IDs of the sessions that are still stored for a deleted pubky, as `lookUp` asks for. */
const lookUpSessionsOf = async (lookUp: SessionToClear, dispatch: Dispatch): Promise<void> => {
	const { pubky } = lookUp;
	const ids = await listStoredSessionIds(pubky);
	// Added again: one of them may be its new session. Its next deletion clears the others.
	if (!ids || getPubkyDataFromStore(pubky)) return;
	const noted = getSessionsToClearFromStore().filter(session => session.pubky === pubky);
	for (const sessionId of ids) {
		if (!noted.some(session => session.sessionId === sessionId)) dispatch(addSessionToClear({ pubky, sessionId }));
	}
	// A later deletion of the pubky has a look-up of its own: this one may not know its sessions.
	dispatch(removeSessionToClear(lookUp));
};

/**
 * Clears the session secrets that deleted pubkys left. One that fails stays noted for the next start
 * or return to Ring. Only pubkys deleted here lose theirs: other Ring builds on the phone share the
 * keychain, and can list pubkys that this one doesn't. One that lists a pubky deleted here loses its
 * session for it, also one saved before a later try: nothing tells whose a session is.
 */
export const clearDeletedSessions = async (dispatch: Dispatch): Promise<void> => {
	const toLookUp = getSessionsToClearFromStore().filter(({ sessionId }) => !sessionId);
	await Promise.all(toLookUp.map(lookUp => lookUpSessionsOf(lookUp, dispatch)));
	await Promise.all(
		getSessionsToClearFromStore().map(async session => {
			const { pubky, sessionId } = session;
			if (!sessionId) return;
			const cleared = await resetSessionSecret({ pubky, sessionId });
			if (cleared.isOk() && cleared.value) dispatch(removeSessionToClear(session));
		}),
	);
};

/** Clears every session secret of a pubky that was just deleted, listed or not. */
const clearSessionsOf = async (pubky: string, dispatch: Dispatch): Promise<Result<boolean>> => {
	// `removePubky` noted them, so what can't be cleared now is tried again later.
	const cleared = await resetPubkySessionSecrets({ pubky });
	await clearDeletedSessions(dispatch);
	return cleared;
};

const saveHomeserverSession = async ({
	pubky,
	sessionInfo,
	dispatch,
	cleanupOnly = false,
}: {
	pubky: string;
	sessionInfo: SessionInfo;
	dispatch: Dispatch;
	cleanupOnly?: boolean;
}): Promise<Result<PubkySession>> => {
	const session: PubkySession = {
		id: uuid(sessionInfo.grant_secret, SESSION_ID_NAMESPACE),
		grant_id: sessionInfo.grant_id,
		capabilities: sessionInfo.capabilities,
		created_at: Date.now(),
		homeserver: normalizeHomeserver(sessionInfo.homeserver),
		...(cleanupOnly ? { cleanupOnly: true } : {}),
	};
	const secretRes = await setSessionSecret({
		pubky,
		sessionId: session.id,
		sessionSecret: sessionInfo.grant_secret,
	});

	if (secretRes.isErr()) {
		await revokeUnsavedHomeserverSession(sessionInfo.grant_secret);
		return err(secretRes.error);
	}
	// Deleted meanwhile: nothing would list this session, or sign it out.
	if (!getPubkyDataFromStore(pubky)) {
		dispatch(addSessionToClear({ pubky, sessionId: session.id }));
		await Promise.all([
			clearDeletedSessions(dispatch),
			revokeUnsavedHomeserverSession(sessionInfo.grant_secret),
		]);
		return err(i18n.t('errors.signInFailed'));
	}

	dispatch(addSession({ pubky, session }));
	return ok(session);
};

export const getSignupToken = ({
	homeserver,
	adminPassword,
}: {
	homeserver: string;
	adminPassword: string;
}): Promise<Result<string>> => {
	return _getSignupToken(homeserver, adminPassword);
};

export const republishHomeserver = async ({
	pubky,
	secretKey,
	homeserver,
	dispatch,
}: {
	pubky: string;
	secretKey?: string;
	homeserver: string;
	dispatch: Dispatch;
}): Promise<Result<string>> => {
	if (getPubkyDataFromStore(pubky)?.sourceApp) {
		return err(i18n.t('sharedPubky.homeserverUnsupported'));
	}
	console.log(`[republish] Starting for ${pubky} via ${homeserver}`);
	if (!secretKey) {
		const secretKeyRes = await getPubkySigningKey(pubky);
		if (secretKeyRes.isErr()) {
			console.error(`[republish] Failed to load secret key for ${pubky}:`, secretKeyRes.error.message);
			return err(secretKeyRes.error.message);
		}
		secretKey = secretKeyRes.value;
	}
	const res = await _republishHomeserver(secretKey, homeserver);
	if (res.isErr()) {
		console.error(`[republish] Failed for ${pubky} via ${homeserver}:`, res.error.message);
		return err(res.error.message);
	}
	dispatch(setHomeserver({ pubky, homeserver }));
	console.log(`[republish] Succeeded for ${pubky} via ${homeserver}:`, res.value);
	return ok(res.value);
};

export const republishAllHomeserverRecords = async ({
	pubkys,
	dispatch,
}: {
	pubkys: TPubkys;
	dispatch: Dispatch;
}): Promise<RepublishAllHomeserverRecordsSummary> => {
	const summary: RepublishAllHomeserverRecordsSummary = {
		total: Object.keys(pubkys).length,
		succeeded: 0,
		failed: 0,
		skipped: 0,
	};

	console.log(`[republish] Starting batch for ${summary.total} pubkys`);
	const republishablePubkys = Object.entries(pubkys).filter(([pubky, data]) => {
		const hasHomeserver = !!data.homeserver;
		if (!hasHomeserver) {
			console.log(`[republish] Skipping batch item for ${pubky}: no homeserver`);
		}
		return hasHomeserver && !data.sourceApp;
	});
	summary.skipped = summary.total - republishablePubkys.length;

	const results = await Promise.all(
		republishablePubkys.map(async ([pubky, data]) => {
			const res = await republishHomeserver({
				pubky,
				homeserver: data.homeserver,
				dispatch,
			});

			if (res.isErr()) {
				console.error(`[republish] Batch item failed for ${pubky}:`, res.error.message);
			}

			return res;
		}),
	);

	summary.succeeded = results.filter(res => res.isOk()).length;
	summary.failed = results.length - summary.succeeded;

	console.log(
		`[republish] Batch finished: ${summary.succeeded} succeeded, ${summary.failed} failed, ${summary.skipped} skipped`,
	);
	return summary;
};

export const createNewPubky = async (dispatch: Dispatch): Promise<Result<string>> => {
	try {
		const genKeyRes = await generateMnemonicPhraseAndKeypair();
		if (genKeyRes.isErr()) {
			showToast({
				type: 'error',
				title: i18n.t('common.error'),
				description: i18n.t('pubkyErrors.failedToGenerateSecretKey'),
			});
			console.error('Failed to generate secret key');
			return err(i18n.t('pubkyErrors.failedToGenerateSecretKey'));
		}

		const mnemonic = genKeyRes.value.mnemonic;
		const secretKey = genKeyRes.value.secret_key;
		const pubky = genKeyRes.value.public_key;
		return await savePubky({
			mnemonic,
			secretKey,
			pubky,
			dispatch,
			backupPreference: EBackupPreference.unknown,
		});
	} catch (error) {
		console.error('Error creating pubky:', error);
		showToast({
			type: 'error',
			title: i18n.t('common.error'),
			description: i18n.t('pubkyErrors.failedToCreatePubky'),
		});
		return err(i18n.t('pubkyErrors.failedToCreatePubky'));
	}
};

/**
 * Creates a new pubky and signs up with the provided invite code automatically
 */
export const createPubkyWithInviteCode = async (
	inviteCode: string,
	dispatch: Dispatch,
	homeserver: string = DEFAULT_HOMESERVER,
): Promise<Result<{ pubky: string }>> => {
	try {
		// Generate new pubky
		const genKeyRes = await generateMnemonicPhraseAndKeypair();
		if (genKeyRes.isErr()) {
			return err(i18n.t('pubkyErrors.failedToGenerateSecretKey'));
		}

		const mnemonic = genKeyRes.value.mnemonic;
		const secretKey = genKeyRes.value.secret_key;
		const pubky = genKeyRes.value.public_key;

		dispatch(addProcessing({ pubky }));
		try {
			const saveRes = await savePubky({
				mnemonic,
				secretKey,
				pubky,
				dispatch,
				backupPreference: EBackupPreference.unknown,
				isBackedUp: false,
			});

			if (saveRes.isErr()) {
				return err(i18n.t('pubkyErrors.failedToSavePubky'));
			}

			// Set the homeserver
			dispatch(setHomeserver({ pubky, homeserver }));

			// Sign up to homeserver with invite code
			const signupRes = await signUpToHomeserver({
				pubky,
				secretKey,
				homeserver,
				signupToken: inviteCode,
				dispatch,
			});

			if (signupRes.isErr()) {
				console.log('Signup failed, attempting signin...');
				// If signup fails, try to sign in (in case it's an existing pubky)
				const signinRes = await signInToHomeserver({
					pubky,
					homeserver,
					secretKey,
					dispatch,
				});

				if (signinRes.isErr()) {
					console.error('Signin also failed:', signinRes.error);
					return err(signupRes.error);
				}
				console.log('Signin succeeded');
			} else {
				console.log('Signup succeeded');
			}
			return ok({ pubky });
		} finally {
			dispatch(removeProcessing({ pubky }));
		}
	} catch (error) {
		console.error('Error creating pubky with invite code:', error);
		return err(i18n.t('errors.failedToCreatePubkyWithInvite'));
	}
};

export const getProfileAvatar = async (pubky: string, app: string = 'pubky.app'): Promise<Result<string>> => {
	try {
		const profileUrl = `pubky://${pubky}/pub/${app}/profile.json`;
		let profile = await get(profileUrl);
		if (profile.isErr()) {
			return err(profile.error.message);
		}
		const profileData = JSON.parse(profile.value);

		const imageSrc = await get(profileData.image);
		if (imageSrc.isErr()) {
			return err(imageSrc.error.message);
		}
		const imageSrcData = JSON.parse(imageSrc.value);

		const image = await get(imageSrcData.src);
		if (image.isErr()) {
			return err(image.error.message);
		}

		if (image.value.startsWith('base64:')) {
			// Handle binary data (image)
			const base64Data = image.value.substring(7); // Remove "base64:" prefix
			const dataUri = `data:image/jpeg;base64,${base64Data}`;
			return ok(dataUri);
		}
		return err(i18n.t('pubkyErrors.expectedImageData'));
	} catch (e) {
		return err(JSON.stringify(e));
	}
};

export const getProfileInfo = async (pubky: string, app: string = 'pubky.app'): Promise<Result<TProfile>> => {
	try {
		const profileUrl = `pubky://${pubky}/pub/${app}/profile.json`;
		let profile = await get(profileUrl);
		if (profile.isErr()) {
			return err(profile.error.message);
		}
		const profileData = JSON.parse(profile.value);
		if (!profileData.name) {
			return ok(defaultProfile);
		}
		return ok(profileData);
	} catch (e) {
		return err(JSON.stringify(e));
	}
};

const lookupHomeserver = async (pubky: string): Promise<string> => {
	const res = await getHomeserver(pubky);
	if (
		res.isOk() &&
		res.value &&
		!res.value.toLowerCase().includes('error') &&
		!res.value.toLowerCase().includes('no homeserver')
	) {
		return res.value;
	}
	return defaultPubkyState.homeserver;
};

/**
 * Find the homeserver of a pubky just imported, sign in there and take its profile name, in the
 * background. A failure leaves the key imported: Setup can retry. `keepName` when the user gave it one.
 */
const connectImportedPubky = async (
	pubky: string,
	secretKey: string,
	dispatch: Dispatch,
	keepName = false,
): Promise<void> => {
	const importedName = getPubkyDataFromStore(pubky)?.name;
	dispatch(addProcessing({ pubky }));
	try {
		// A sign-out asked for meanwhile waits for all of it, and ends this session too.
		const homeserver = await withHomeserverOperation(pubky, async () => {
			const lookup = await resolveHomeserver(pubky);
			// Deleted meanwhile, or nothing to sign in to.
			if (lookup.isErr() || !lookup.value || !getPubkyDataFromStore(pubky)) return undefined;
			dispatch(setHomeserver({ pubky, homeserver: lookup.value }));
			await signInToHomeserver({
				pubky,
				homeserver: lookup.value,
				dispatch,
				secretKey,
				allowRepublish: false,
			});
			return lookup.value;
		});
		// If they're using Synonym's default or staging homeserver, fetch the profile name and set it accordingly.
		if (keepName || (homeserver !== PRODUCTION_HOMESERVER && homeserver !== STAGING_HOMESERVER)) return;
		const app = homeserver === STAGING_HOMESERVER ? STAGING_APP_HOST : PRODUCTION_APP_HOST;
		const profileInfo = await getProfileInfo(pubky, app);
		// Keep the allocated default unless the profile name is usable and does not reuse another key's number.
		const profileName = profileInfo.isOk()
			? usableProfileName(getAllPubkysFromStore(), pubky, profileInfo.value.name)
			: undefined;
		// A name the user gave it meanwhile stays.
		if (profileName && getPubkyDataFromStore(pubky)?.name === importedName) {
			dispatch(setPubkyData({ pubky, data: { name: profileName } }));
		}
	} catch (error) {
		console.error('Error connecting the imported pubky:', error);
	} finally {
		dispatch(removeProcessing({ pubky }));
	}
};

/**
 * Save a key to the keychain and wait until it reads back, and until `confirm` is done, which lists the pubky
 * as Ring's own. Nothing else touches the key in between. A failure leaves Ring as it was.
 */
const saveImportedKey = async (
	pubky: string,
	secretKey: string,
	mnemonic: string,
	startEpoch: number,
	confirm: () => Promise<Result<void>>,
): Promise<Result<void>> => {
	const failed = i18n.t('pubkyErrors.failedToSaveToKeychain');
	const isWiped = (): boolean => isKeychainWipeActiveOrCompleted(startEpoch);
	// Wiped since the import began.
	if (isWiped()) return err(failed);
	const saved = await savePubkySecrets({
		pubky,
		secretKey,
		mnemonic,
		isListed: !!getPubkyDataFromStore(pubky),
		confirm: async () => (isWiped() ? err(failed) : confirm()),
	}).catch((error: unknown) => err<void>(error instanceof Error ? error.message : failed));
	// The wipe took the key with it.
	if (isWiped()) return err(failed);
	if (saved.isErr()) {
		console.error('Failed to save keychain value', saved.error);
		return err(failed);
	}
	return saved;
};

/**
 * Import a key: done once the keychain holds it. Finding and signing in to its homeserver goes on
 * in the background.
 */
export const importPubky = async ({
	secretKey,
	dispatch,
	mnemonic = '',
}: {
	secretKey: string;
	dispatch: Dispatch;
	mnemonic?: string;
}): Promise<Result<string>> => {
	try {
		const startEpoch = getKeychainWipeEpoch();
		const pubkyRes = await getPublicKeyFromSecretKey(secretKey);
		if (pubkyRes.isErr()) {
			console.error('Failed to get public key from secret key');
			return err(i18n.t('pubkyErrors.failedToGetPublicKey'));
		}
		const pubky = pubkyRes.value.public_key;
		const backupPreference = mnemonic ? EBackupPreference.recoveryPhrase : EBackupPreference.encryptedFile;
		const matches = await checkMnemonic(mnemonic, secretKey, pubky);
		if (matches.isErr()) return err(matches.error);
		let known: Pubky | undefined;
		const saved = await saveImportedKey(pubky, secretKey, mnemonic, startEpoch, async () => {
			const name = nextDefaultPubkyName(getAllPubkysFromStore());
			known = getPubkyDataFromStore(pubky);
			dispatch(addPubky({ pubky, backupPreference, isBackedUp: true, name }));
			dispatch(setPubkyData({ pubky, data: { sourceApp: undefined } }));
			// Ring clears the key of a pubky that is still another app's at its next start, once that app is gone.
			if (known?.sourceApp) await flushStore().catch(() => undefined);
			return ok(undefined);
		});
		if (saved.isErr()) return err(saved.error);
		publishOwnedPubky(pubky, secretKey);
		// Signing in looks who manages a pubky only when it is new here, and this one was another app's.
		if (known?.sourceApp && known.signedUp) restoreDispatch(pubky, secretKey).catch(() => undefined);
		connectImportedPubky(pubky, secretKey, dispatch);
		return ok(pubky);
	} catch (error) {
		console.error('Error saving pubky:', error);
		return err(i18n.t('pubkyErrors.errorSavingPubky'));
	}
};

/**
 * Adds a pubky owned by another app. Only the reference is stored:
 * the secret key stays with the owning app and is read just in time for signing.
 */
export const adoptExternalPubky = async ({
	pubky,
	sourceApp,
	dispatch,
}: {
	pubky: string;
	sourceApp: string;
	dispatch: Dispatch;
}): Promise<void> => {
	// A stale card can offer a pubky Ring already lists, and adopting it again would relabel it.
	if (getPubkyDataFromStore(pubky)) {
		return;
	}
	const homeserver = await lookupHomeserver(pubky);
	// A second Use tapped during the lookup may have adopted it already. Naming it again would renumber it.
	if (getPubkyDataFromStore(pubky)) {
		return;
	}
	const name = nextExternalPubkyName(getAllPubkysFromStore());
	dispatch(addPubky({ pubky, backupPreference: EBackupPreference.unknown, isBackedUp: true }));
	dispatch(
		setPubkyData({
			pubky,
			data: {
				sourceApp,
				name,
				signedUp: !!homeserver,
				homeserver,
			},
		}),
	);
};

/**
 * Make `pubky`, which Ring only uses so far, its own, for the user who asked to have it managed here. Returns the
 * key, for the take-over at the Dispatch that has to follow: it is noted as open.
 *
 * One write to the store does it, once the keychain holds a copy of the key that `sourceApp` shares. Whatever
 * fails or stops before that is saved leaves the pubky with that app. From then on Ring needs nothing of it.
 * `signer` is the ID of the signer that manages the pubky so far, if known.
 */
export const ownExternalPubky = async (
	pubky: string,
	sourceApp: string,
	signer: string | undefined,
	dispatch: Dispatch,
): Promise<Result<string>> => {
	const failed = i18n.t('manageInRing.failed');
	const startEpoch = getKeychainWipeEpoch();
	const shared = await getExternalSecretKey(pubky, sourceApp);
	if (shared.isErr()) return err(failed);
	const { value: secretKey } = shared;
	/** The reference, unless it was removed or imported meanwhile, or is about to be removed. */
	const reference = (): Pubky | undefined => {
		const data = getPubkyDataFromStore(pubky);
		return data?.sourceApp === sourceApp && !removing.has(pubky) ? data : undefined;
	};
	if (!reference()) return err(failed);
	let isNamed = false;
	const own = async (): Promise<Result<void>> => {
		const data = reference();
		if (!data) return err(failed);
		isNamed = !isDefaultPubkyName(data.name, true);
		setPubkyDataInStore(pubky, {
			sourceApp: undefined,
			dispatchNotice: 'takeover-failed',
			dispatchTakeOverFrom: signer,
			manageInRingAsked: true,
			// Nobody has a backup of this copy, and Ring doesn't know the recovery phrase.
			backupPreference: EBackupPreference.encryptedFile,
			isBackedUp: false,
		});
		try {
			await flushStore();
			return ok(undefined);
		} catch {
			const unset = { dispatchNotice: undefined, dispatchTakeOverFrom: undefined, manageInRingAsked: undefined };
			setPubkyDataInStore(pubky, { ...unset, ...data });
			await flushStore().catch(() => undefined);
			return err(failed);
		}
	};
	const saved = await saveImportedKey(pubky, secretKey, '', startEpoch, own);
	if (saved.isErr()) return err(failed);
	publishOwnedPubky(pubky, secretKey);
	connectImportedPubky(pubky, secretKey, dispatch, isNamed);
	return ok(secretKey);
};

/** Whether the recovery phrase, if there is one, makes the key. */
const checkMnemonic = async (mnemonic: string, secretKey: string, pubky: string): Promise<Result<void>> => {
	if (!mnemonic) return ok(undefined);
	const res = await mnemonicPhraseToKeypair(mnemonic);
	if (res.isErr()) return err(res.error.message);
	if (res.value.secret_key !== secretKey) return err(i18n.t('pubkyErrors.mnemonicDoesNotMatchSecretKey'));
	if (res.value.public_key !== pubky) return err(i18n.t('pubkyErrors.mnemonicDoesNotMatchPubky'));
	return ok(undefined);
};

/** Ring holds the secret now, so any earlier reference to an owning app is stale. */
const ownPubky = (pubky: string, secretKey: string, dispatch: Dispatch): void => {
	dispatch(setPubkyData({ pubky, data: { sourceApp: undefined } }));
	publishOwnedPubky(pubky, secretKey);
};

export const savePubky = async ({
	secretKey,
	pubky,
	dispatch,
	mnemonic = '',
	backupPreference = EBackupPreference.unknown,
	isBackedUp = false,
	signupToken = '',
}: {
	secretKey: string;
	pubky: string;
	dispatch: Dispatch;
	mnemonic?: string;
	backupPreference?: EBackupPreference;
	isBackedUp?: boolean;
	signupToken?: string;
}): Promise<Result<string>> => {
	try {
		// Ensure the mnemonic phrase generates the expected secretKey
		const matches = await checkMnemonic(mnemonic, secretKey, pubky);
		if (matches.isErr()) return err(matches.error);
		if (!mnemonic) {
			// If no mnemonic is provided we have to default to the encrypted file.
			backupPreference = EBackupPreference.encryptedFile;
		}
		// A stored default name keeps the label stable when pubkys are reordered or deleted.
		const name = nextDefaultPubkyName(getAllPubkysFromStore());
		dispatch(addPubky({ pubky, backupPreference, isBackedUp, signupToken, name }));
		const startEpoch = typeof getKeychainWipeEpoch === 'function' ? getKeychainWipeEpoch() : 0;
		// Don't await this, we don't want to block the UI for devices with slower Keychains.
		savePubkySecrets({
			pubky,
			secretKey,
			mnemonic,
		})
			.then(response => {
				if (
					typeof isKeychainWipeActiveOrCompleted === 'function' &&
					isKeychainWipeActiveOrCompleted(startEpoch)
				) {
					return;
				}
				if (response.isErr()) {
					console.error('Failed to save keychain value');
					showToast({
						type: 'error',
						title: i18n.t('pubkyErrors.failedToSaveToKeychain'),
						description: response.error.message,
					});
					deletePubky(pubky, dispatch).then();
					return;
				}
				ownPubky(pubky, secretKey, dispatch);
			})
			.catch(error => {
				if (
					typeof isKeychainWipeActiveOrCompleted === 'function' &&
					isKeychainWipeActiveOrCompleted(startEpoch)
				) {
					return;
				}
				console.error('Failed to save keychain value', error);
				showToast({
					type: 'error',
					title: i18n.t('pubkyErrors.failedToSaveToKeychain'),
					description: error instanceof Error ? error.message : i18n.t('keychain.failedToSetValue'),
				});
				deletePubky(pubky, dispatch).then();
			});
		return ok(pubky);
	} catch (e) {
		console.error('Error saving pubky:', e);
		return err(i18n.t('pubkyErrors.errorSavingPubky'));
	}
};

// The references that are being removed: Ring doesn't make one its own any more then.
const removing = new Set<string>();

/**
 * The key belongs to another app, so only the reference and Ring-owned session/passkey state are ours to clear.
 * With a copy of the key that is left when Ring was closed before the pubky became its own. That goes first, so
 * a failure keeps the reference and the removal can be repeated. One that an import made Ring's own by then stays.
 */
const removeExternalPubky = async (pubky: string, dispatch: Dispatch): Promise<Result<boolean>> => {
	const isReference = (): boolean => !!getPubkyDataFromStore(pubky)?.sourceApp;
	removing.add(pubky);
	try {
		const cleared = await resetPubkyKeychainData(pubky, isReference);
		if (cleared.isErr() || !isReference()) return cleared;
		dispatch(removePubky(pubky));
		await clearSessionsOf(pubky, dispatch);
		return cleared;
	} finally {
		removing.delete(pubky);
	}
};

export const deletePubky = async (pubky: string, dispatch: Dispatch): Promise<Result<string>> => {
	try {
		if (getPubkyDataFromStore(pubky)?.sourceApp) {
			const removed = await removeExternalPubky(pubky, dispatch);
			if (removed.isErr()) {
				console.error('Failed to remove the key of a pubky from another app:', removed.error);
				return err(i18n.t('pubkyErrors.errorDeletingPubky'));
			}
			return ok(pubky);
		}
		// The shared record goes first, so a failure keeps the pubky and the delete can be retried.
		const unpublishRes = await unpublishOwnedPubky(pubky);
		if (unpublishRes.isErr()) {
			console.error('Failed to remove the shared pubky record:', unpublishRes.error);
			return err(i18n.t('pubkyErrors.errorDeletingPubky'));
		}
		dispatch(removePubky(pubky));
		// Don't await this, we don't want to block the UI for devices with slower Keychains.
		Promise.all([resetPubkyKeychainData(pubky), clearSessionsOf(pubky, dispatch)])
			.then(([keychainRes, sessionRes]) => {
				const error = [keychainRes, sessionRes].find(result => result.isErr());
				if (error?.isErr()) {
					showToast({
						type: 'error',
						title: i18n.t('pubkyErrors.failedToDelete'),
						description: error.error.message,
					});
					console.error('Failed to delete pubky data from keychain');
				}
			})
			.catch(error => {
				console.error('Failed to delete pubky data from keychain', error);
			});
		return ok(pubky);
	} catch (error) {
		console.error('Error deleting pubky:', error);
		return err(i18n.t('pubkyErrors.errorDeletingPubky'));
	}
};

/**
 * Publishes a shared record for every pubky this app owns so other apps can use them.
 * Runs on every app start and is idempotent.
 */
export const publishAllOwnedPubkys = async (pubkys: TPubkys): Promise<void> => {
	const startEpoch = typeof getKeychainWipeEpoch === 'function' ? getKeychainWipeEpoch() : 0;
	await Promise.all(
		Object.entries(pubkys).map(async ([pubky, { sourceApp }]) => {
			if (sourceApp) {
				return;
			}
			const secretKeyRes = await getPubkySigningKey(pubky);
			if (
				typeof isKeychainWipeActiveOrCompleted === 'function' &&
				isKeychainWipeActiveOrCompleted(startEpoch)
			) {
				return;
			}
			if (secretKeyRes.isOk()) {
				await publishOwnedPubky(pubky, secretKeyRes.value);
			}
		}),
	);
};

/**
 * Removes adopted pubkys whose owning app no longer publishes them.
 * Read failures are ignored so a temporary error never deletes a reference.
 */
export const pruneMissingExternalPubkys = async (pubkys: TPubkys, dispatch: Dispatch): Promise<void> => {
	const externalRes = await listExternalPubkys();
	if (externalRes.isErr()) {
		return;
	}
	const missing = Object.entries(pubkys).filter(
		([pubky, { sourceApp }]) =>
			sourceApp &&
			// Ring can have made it its own while it read the list.
			getPubkyDataFromStore(pubky)?.sourceApp === sourceApp &&
			!externalRes.value.some(record => record.pubky === pubky && record.sourceApp === sourceApp),
	);
	if (missing.length === 0) {
		return;
	}
	const removed = await Promise.all(missing.map(([pubky]) => removeExternalPubky(pubky, dispatch)));
	// One that couldn't go yet is tried again the next time.
	if (!removed.some(result => result.isOk() && result.value)) return;
	showToast({
		type: 'info',
		title: i18n.t('sharedPubky.sourceLostTitle'),
		description: i18n.t('sharedPubky.sourceLostDescription'),
	});
};

/**
 * Loads only the signing secret key for a pubky without reading its mnemonic entry.
 */
export const getPubkySigningKey = async (pubky: string): Promise<Result<string>> => {
	const sourceApp = getPubkyDataFromStore(pubky)?.sourceApp;
	if (sourceApp) {
		const externalRes = await getExternalSecretKey(pubky, sourceApp);
		return externalRes.isErr() ? err(externalRes.error.message) : ok(externalRes.value);
	}
	try {
		const res = await getPubkySigningSecret(pubky);
		if (res.isErr()) {
			console.error('Failed to get secret key from keychain');
			return err(i18n.t('pubkyErrors.failedToGetSecretKeyFromKeychain'));
		}
		if (!res.value) {
			console.error('Secret key not found in keychain');
			return err(i18n.t('pubkyErrors.secretKeyNotFoundInKeychain'));
		}
		return ok(res.value);
	} catch {
		return err(i18n.t('pubkyErrors.unableToGetSecretKey'));
	}
};

export const getPubkySecretKey = async (
	pubky: string,
	options: { includeMnemonic?: boolean } = {},
): Promise<Result<IKeychainData>> => {
	if (options.includeMnemonic === false) {
		const signingKeyRes = await getPubkySigningKey(pubky);
		return signingKeyRes.isErr()
			? err(signingKeyRes.error.message)
			: ok({ secretKey: signingKeyRes.value, mnemonic: '' });
	}
	const sourceApp = getPubkyDataFromStore(pubky)?.sourceApp;
	if (sourceApp) {
		const externalRes = await getExternalSecretKey(pubky, sourceApp);
		return externalRes.isErr()
			? err(externalRes.error.message)
			: ok({ secretKey: externalRes.value, mnemonic: '' });
	}
	try {
		const res = await getPubkyKeychainData(pubky);
		if (res.isErr()) {
			console.error('Failed to get secret key from keychain');
			return err(i18n.t('pubkyErrors.failedToGetSecretKeyFromKeychain'));
		}
		if (!res.value?.secretKey) {
			console.error('Secret key not found in keychain');
			return err(i18n.t('pubkyErrors.secretKeyNotFoundInKeychain'));
		}
		return ok(res.value);
	} catch {
		return err(i18n.t('pubkyErrors.unableToGetSecretKey'));
	}
};

export const signUpToHomeserver = async ({
	pubky,
	secretKey,
	homeserver,
	signupToken = '',
	dispatch,
}: {
	pubky: string;
	secretKey?: string;
	homeserver: string;
	signupToken?: string;
	dispatch: Dispatch;
}): Promise<Result<SessionInfo>> => {
	if (getPubkyDataFromStore(pubky)?.sourceApp) {
		return err(i18n.t('sharedPubky.homeserverUnsupported'));
	}
	if (!secretKey) {
		const secretKeyRes = await getPubkySigningKey(pubky);
		if (secretKeyRes.isErr()) {
			return err(secretKeyRes.error.message);
		}
		secretKey = secretKeyRes.value;
	}
	const signUpRes = await signUp(secretKey, homeserver, signupToken, appApplicationId);
	if (signUpRes.isErr()) {
		return err(getErrorMessage(signUpRes.error, i18n.t('errors.signupFailed')));
	}
	const sessionInfo = signUpRes.value;
	republishHomeserver({
		pubky,
		secretKey,
		homeserver,
		dispatch,
	});
	dispatch(setHomeserver({ pubky, homeserver }));
	const saveSessionRes = await saveHomeserverSession({ pubky, sessionInfo, dispatch });
	if (saveSessionRes.isErr()) {
		return err(getErrorMessage(saveSessionRes.error, i18n.t('keychain.failedToSetValue')));
	}
	dispatch(setSignedUp({ pubky, signedUp: true }));
	return ok(sessionInfo);
};

const PKARR_RESOLVE_RETRY_DELAYS_MS = [1500, 3000];

const isHomeserverResolutionMiss = (error: unknown): boolean => {
	const message = getErrorMessage(error, '');
	return !/Server responded with an error:/i.test(message) && /could not resolve homeserver\b/i.test(message);
};

const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

const signIn = async (secretKey: string): Promise<Result<SessionInfo>> =>
	withClockText(await nativeSignIn(secretKey, appApplicationId));

// Cold Pkarr clients can transiently miss a published record before DHT/relays settle.
// Retry read-only sign-in before failing (upstream: pubky/pubky-homeserver#907).
const signInWithResolutionRetries = async (secretKey: string): Promise<Result<SessionInfo>> => {
	let result = await signIn(secretKey);
	for (const waitMs of PKARR_RESOLVE_RETRY_DELAYS_MS) {
		if (result.isOk() || !isHomeserverResolutionMiss(result.error)) break;
		await delay(waitMs);
		result = await signIn(secretKey);
	}
	return result;
};

export const signInToHomeserver = async ({
	pubky,
	homeserver,
	dispatch,
	secretKey,
	allowRepublish = true,
}: {
	pubky: string;
	homeserver?: string;
	dispatch: Dispatch;
	secretKey?: string;
	allowRepublish?: boolean;
}): Promise<Result<SessionInfo>> => {
	const pubkyData = getPubkyDataFromStore(pubky);
	if (pubkyData?.sourceApp) {
		return err(i18n.t('sharedPubky.homeserverUnsupported'));
	}
	const republishTarget = homeserver || (pubkyData?.homeserver ?? DEFAULT_HOMESERVER);
	if (allowRepublish && !republishTarget) {
		return err(i18n.t('pubkyErrors.homeserverNotFound'));
	}
	if (!secretKey) {
		const secretKeyRes = await getPubkySigningKey(pubky);
		if (secretKeyRes.isErr()) {
			return err(getErrorMessage(secretKeyRes.error, i18n.t('errors.failedToGetSecretKey')));
		}
		secretKey = secretKeyRes.value;
	}
	let response: SessionInfo;
	const signInRes = allowRepublish
		? await signIn(secretKey)
		: await signInWithResolutionRetries(secretKey);
	if (signInRes.isErr()) {
		if (!allowRepublish) return err(signInRes.error);
		const republishRes = await republishHomeserver({
			pubky,
			secretKey,
			homeserver: republishTarget,
			dispatch,
		});
		if (republishRes.isErr()) {
			// If we also get an error from signUp, return the initial signIn response error.
			return err(getErrorMessage(signInRes.error, i18n.t('errors.signInFailed')));
		}
		// Attempt to signin now
		const signInResTwo = await signIn(secretKey);
		if (signInResTwo.isErr()) {
			return err(getErrorMessage(signInResTwo.error, i18n.t('errors.signInFailed')));
		}
		response = signInResTwo.value;
	} else {
		response = signInRes.value;
	}
	const actualHomeserver = normalizeHomeserver(response.homeserver);
	if (!allowRepublish && homeserver && actualHomeserver !== normalizeHomeserver(homeserver)) {
		const cleanup = await revokeUnsavedHomeserverSession(response.grant_secret);
		if (cleanup.isErr()) {
			const saved = await saveHomeserverSession({
				pubky,
				sessionInfo: response,
				dispatch,
				cleanupOnly: true,
			});
			if (saved.isErr()) return err(saved.error);
		}
		if (actualHomeserver) {
			return err(new HomeserverChangedError(actualHomeserver, i18n.t('homeservers.accountChanged')));
		}
		return err(i18n.t('homeservers.accountChanged'));
	}
	const saveSessionRes = await saveHomeserverSession({ pubky, sessionInfo: response, dispatch });
	if (saveSessionRes.isErr()) {
		return err(getErrorMessage(saveSessionRes.error, i18n.t('keychain.failedToSetValue')));
	}
	dispatch(setSignedUp({ pubky, signedUp: true }));
	if (!pubkyData?.signedUp) restoreDispatch(pubky, secretKey).catch(() => undefined);
	return ok(response);
};

/**
 * Signs in to an existing account on a homeserver other than the one the pubky's record
 * currently names, or for a key without a record. Sign-in follows the published record, so
 * the record is pointed at `homeserver` first. On any failure it is restored to the mapping
 * read from the network just before, and Ring's stored homeserver only changes on success.
 */
export const signInToOtherHomeserver = async ({
	pubky,
	homeserver,
	secretKey,
	dispatch,
}: {
	pubky: string;
	homeserver: string;
	secretKey: string;
	dispatch: Dispatch;
}): Promise<Result<SessionInfo>> => {
	if (getPubkyDataFromStore(pubky)?.sourceApp) {
		return err(i18n.t('sharedPubky.homeserverUnsupported'));
	}
	const targetHomeserver = normalizeHomeserver(homeserver);
	if (!targetHomeserver) {
		return err(i18n.t('pubkyErrors.homeserverNotFound'));
	}
	return withHomeserverOperation(pubky, async () => {
		// Read the current Pkarr mapping via the SDK (cache-first) rather than Ring's stored homeserver.
		const currentRes = await resolveHomeserver(pubky);
		if (currentRes.isErr()) {
			return err(getErrorMessage(currentRes.error, i18n.t('errors.signInFailed')));
		}
		const previousHomeserver = currentRes.value;
		const needsRepublish = previousHomeserver !== targetHomeserver;
		const failWithRestore = async (error: Error): Promise<Result<SessionInfo>> => {
			if (!needsRepublish || !previousHomeserver) return err(error);
			const restored = await _republishHomeserver(secretKey, previousHomeserver);
			if (restored.isOk()) return err(error);
			console.error(
				`[signin] Failed to restore ${pubky}'s record to ${previousHomeserver}:`,
				restored.error.message,
			);
			const separator = /[.!?]$/.test(error.message) ? ' ' : '. ';
			return err(new Error(`${error.message}${separator}${i18n.t('homeservers.recordNotRestored')}`));
		};
		if (needsRepublish) {
			const publishRes = await _republishHomeserver(secretKey, targetHomeserver);
			if (publishRes.isErr()) {
				// Publishing may have reached some relays before failing.
				return failWithRestore(new Error(getErrorMessage(publishRes.error, i18n.t('errors.signInFailed'))));
			}
		}
		const signInRes = await signIn(secretKey);
		if (signInRes.isErr()) {
			const message = getErrorMessage(signInRes.error, i18n.t('errors.signInFailed'));
			return failWithRestore(isNoAccountResponse(message) ? new NoAccountError(message) : new Error(message));
		}
		const response = signInRes.value;
		const actualHomeserver = normalizeHomeserver(response.homeserver);
		if (actualHomeserver !== targetHomeserver) {
			const cleanup = await revokeUnsavedHomeserverSession(response.grant_secret);
			if (cleanup.isErr()) {
				await saveHomeserverSession({ pubky, sessionInfo: response, dispatch, cleanupOnly: true });
			}
			const changedError = new Error(i18n.t('homeservers.accountChanged'));
			// Never overwrite a concurrent move to a third homeserver with the stale previous record.
			if (actualHomeserver && actualHomeserver !== previousHomeserver) {
				return err(changedError);
			}
			return failWithRestore(changedError);
		}
		const saveSessionRes = await saveHomeserverSession({ pubky, sessionInfo: response, dispatch });
		if (saveSessionRes.isErr()) {
			// The unsaved session was revoked, so the key is not connected there.
			return failWithRestore(
				new Error(getErrorMessage(saveSessionRes.error, i18n.t('keychain.failedToSetValue'))),
			);
		}
		dispatch(setHomeserver({ pubky, homeserver: targetHomeserver }));
		dispatch(setSignedUp({ pubky, signedUp: true }));
		restoreDispatch(pubky, secretKey).catch(() => undefined);
		return ok(response);
	});
};

type TypedPubkyErrorLike = Error & {
	kind?: PubkyErrorKind;
	status?: number;
};

const isTransientHttpStatus = (status: number): boolean => status === 408 || status === 429 || status >= 500;

const isDefinitiveClientHttpStatus = (status: number): boolean =>
	status >= 400 && status < 500 && !isTransientHttpStatus(status);

const isTransientPubkyError = (error: Error): boolean => {
	const { kind, status } = error as TypedPubkyErrorLike;
	if (kind === 'transport' || kind === 'pkarr') return true;
	if (kind === 'server') return typeof status === 'number' && isTransientHttpStatus(status);
	if (kind === 'credentialRefresh') return status === undefined || isTransientHttpStatus(status);
	return false;
};

const isDefinitiveCredentialRefreshError = (error: Error): boolean => {
	const { kind, status } = error as TypedPubkyErrorLike;
	return kind === 'credentialRefresh' && typeof status === 'number' && isDefinitiveClientHttpStatus(status);
};

const IMPORT_SESSION_PREFIX = 'Failed to import session:';
const REVALIDATE_SESSION_PREFIX = 'Failed to revalidate session:';
const INVALID_SESSION_SENTINEL = 'Session is no longer valid';
const INVALID_SESSION_FULL_SENTINEL = 'Session is no longer valid (expired or invalidated)';
const REQUEST_FAILED_PREFIX = 'Request failed:';
const SERVER_ERROR_PREFIX = 'Server responded with an error:';
const AUTH_ERROR_PREFIX = 'Authentication error:';
const CREDENTIAL_REFRESH_PREFIX = 'Credential refresh failed:';
const GRANT_CREDENTIAL_REFRESH_PREFIX = 'Grant credential refresh failed';
const SERVER_ERROR_STATUS_RE = /^Server responded with an error:\s*(\d{3})\b/;
const CREDENTIAL_REFRESH_STATUS_RE =
	/(?:^Server responded with an error:\s*|\bstatus(?:\s*:\s*|\s+)(?:Some\()?|\bHTTP\s+|^)(\d{3})(?!-byte\b)\b/i;
const TRANSIENT_IMPORT_DETAIL_RE =
	/\b(?:timed?\s*out|timeout|network|offline|connection|unreachable|econnrefused|enotfound|dns|socket|tls|ssl)\b/i;

const isDefinitiveInvalidServerResponse = (detail: string): boolean => {
	const match = SERVER_ERROR_STATUS_RE.exec(detail);
	if (!match) return false;
	return isDefinitiveClientHttpStatus(Number(match[1]));
};

const isDefinitiveInvalidCredentialRefresh = (detail: string): boolean => {
	const match = CREDENTIAL_REFRESH_STATUS_RE.exec(detail);
	if (!match) return false;
	return isDefinitiveClientHttpStatus(Number(match[1]));
};

const stripSessionPrefix = (message: string): string => {
	if (message.startsWith(IMPORT_SESSION_PREFIX)) {
		return message.slice(IMPORT_SESSION_PREFIX.length).trim();
	}
	if (message.startsWith(REVALIDATE_SESSION_PREFIX)) {
		return message.slice(REVALIDATE_SESSION_PREFIX.length).trim();
	}
	return message;
};

const isStatuslessCredentialRefreshFailure = (error: Error): boolean => {
	const { kind } = error as TypedPubkyErrorLike;
	if (kind !== undefined && kind !== 'unknown') return false;
	const detail = stripSessionPrefix(error.message.trim());
	const refreshDetail = detail.startsWith(CREDENTIAL_REFRESH_PREFIX)
		? detail.slice(CREDENTIAL_REFRESH_PREFIX.length).trim()
		: detail;
	return refreshDetail === 'Grant credential refresh request failed';
};

const classifyKnownSessionErrorDetail = (detail: string): boolean | undefined => {
	if (!detail) return false;
	if (detail.startsWith(REQUEST_FAILED_PREFIX)) {
		const requestDetail = detail.slice(REQUEST_FAILED_PREFIX.length).trim();
		if (requestDetail.startsWith('Invalid request/URI:')) return true;
		return isDefinitiveInvalidServerResponse(requestDetail);
	}
	if (detail.startsWith(SERVER_ERROR_PREFIX)) {
		return isDefinitiveInvalidServerResponse(detail);
	}
	if (detail.startsWith(CREDENTIAL_REFRESH_PREFIX)) {
		return isDefinitiveInvalidCredentialRefresh(detail.slice(CREDENTIAL_REFRESH_PREFIX.length).trim());
	}
	if (detail.startsWith(GRANT_CREDENTIAL_REFRESH_PREFIX)) {
		return isDefinitiveInvalidCredentialRefresh(detail);
	}
	if (
		detail.startsWith('HTTP transport error:') ||
		detail.startsWith('Pkarr operation failed:') ||
		detail.startsWith('Client build failed:') ||
		detail.startsWith('Failed to parse URL:')
	) {
		return false;
	}
	if (detail.startsWith(AUTH_ERROR_PREFIX)) {
		const authDetail = detail.slice(AUTH_ERROR_PREFIX.length).trim();
		return classifyKnownSessionErrorDetail(authDetail) ?? true;
	}
	return undefined;
};

const isInvalidStoredSessionError = (error: Error): boolean => {
	if (isClockOffError(error) || isTransientPubkyError(error)) return false;
	const { kind, status } = error as TypedPubkyErrorLike;
	if (kind === 'server' || kind === 'credentialRefresh') {
		return typeof status === 'number' && isDefinitiveClientHttpStatus(status);
	}
	if (kind === 'validation' || kind === 'authentication') return true;
	if (kind !== undefined && kind !== 'unknown') return false;
	const message = error.message.trim();
	if (message === INVALID_SESSION_SENTINEL || message === INVALID_SESSION_FULL_SENTINEL) return true;
	if (message.startsWith(IMPORT_SESSION_PREFIX)) {
		const detail = message.slice(IMPORT_SESSION_PREFIX.length).trim();
		return classifyKnownSessionErrorDetail(detail) ?? !TRANSIENT_IMPORT_DETAIL_RE.test(detail);
	}
	if (message.startsWith(REVALIDATE_SESSION_PREFIX)) {
		const detail = message.slice(REVALIDATE_SESSION_PREFIX.length).trim();
		return classifyKnownSessionErrorDetail(detail) ?? false;
	}
	if (message.startsWith(CREDENTIAL_REFRESH_PREFIX)) {
		return isDefinitiveInvalidCredentialRefresh(message.slice(CREDENTIAL_REFRESH_PREFIX.length).trim());
	}
	if (message.startsWith(GRANT_CREDENTIAL_REFRESH_PREFIX)) {
		return isDefinitiveInvalidCredentialRefresh(message);
	}
	return false;
};

const discardStoredSession = async ({
	pubky,
	sessionId,
	dispatch,
}: {
	pubky: string;
	sessionId: string;
	dispatch: Dispatch;
}): Promise<void> => {
	const resetResult = await resetSessionSecret({ pubky, sessionId });
	if (resetResult.isErr()) {
		console.error('Failed to clear invalid homeserver session', resetResult.error.message);
	}
	dispatch(removeSession({ pubky, sessionId }));
};

const listGrantsWithStoredSession = async (
	pubky: string,
	dispatch: Dispatch,
	sessions: PubkySession[],
	homeserver: string,
): Promise<Result<AuthorizedGrants> | undefined> => {
	const storedGrantIds = sessions.map(session => session.grant_id);
	let transientError: Error | undefined;

	for (const session of sessions) {
		if (session.cleanupOnly || normalizeHomeserver(session.homeserver) !== homeserver) continue;
		const sessionSecretRes = await getSessionSecret({ pubky, sessionId: session.id });
		if (sessionSecretRes.isErr()) {
			transientError = sessionSecretRes.error;
			continue;
		}

		const grantsRes = await listGrants(sessionSecretRes.value);
		if (grantsRes.isOk()) {
			return ok({
				grants: omitSignerGrants(
					omitLocalGrants(grantsRes.value, storedGrantIds),
					pubky,
					sessionSecretRes.value,
				),
				sessionId: session.id,
			});
		}

		if (isClockOffError(grantsRes.error)) {
			return err(grantsRes.error);
		}
		if (isTransientPubkyError(grantsRes.error)) {
			transientError = grantsRes.error;
			continue;
		}

		const revalidateResult = await ReactNativePubky.revalidateSession(sessionSecretRes.value);
		if (revalidateResult.isErr()) {
			if (isClockOffError(revalidateResult.error)) {
				return err(new ClockOffError());
			}
			if (
				isInvalidStoredSessionError(revalidateResult.error) ||
				(isDefinitiveCredentialRefreshError(grantsRes.error) &&
					isStatuslessCredentialRefreshFailure(revalidateResult.error))
			) {
				await discardStoredSession({ pubky, sessionId: session.id, dispatch });
				continue;
			}
		}

		transientError = grantsRes.error;
	}

	return transientError ? err(transientError) : undefined;
};

export const listAuthorizedGrants = async ({
	pubky,
	dispatch,
}: {
	pubky: string;
	dispatch: Dispatch;
}): Promise<Result<AuthorizedGrants>> => {
	if (pendingSignOuts.has(pubky)) return err(i18n.t('homeservers.signInRequired'));
	return withHomeserverOperation(pubky, async () => {
		const data = getPubkyDataFromStore(pubky);
		if (pendingSignOuts.has(pubky) || !data?.signedUp) {
			return err(i18n.t('homeservers.signInRequired'));
		}
		if (!grantManagementBindings.listGrants) {
			return err(grantManagementUnavailable('listGrants'));
		}

		const sessions = data.sessions ?? [];
		// A session can still list the old server's grants after a move on another device.
		if (sessions.some(session => !session.cleanupOnly && session.homeserver)) {
			const mapping = await resolveHomeserver(pubky);
			if (mapping.isErr()) return err(mapping.error);
			const homeserver = mapping.value;
			if (!homeserver) return err(i18n.t('pubkyErrors.homeserverNotFound'));

			const storedResult = await listGrantsWithStoredSession(pubky, dispatch, sessions, homeserver);
			if (getPubkyDataFromStore(pubky)?.homeserver !== data.homeserver) {
				return err(i18n.t('homeservers.accountChanged'));
			}
			if (storedResult?.isOk() && homeserver !== data.homeserver) {
				dispatch(setPubkyData({ pubky, data: { homeserver, lastKnownHomeserver: homeserver } }));
			}
			if (storedResult) return storedResult;
		}

		const signInRes = await signInToHomeserver({ pubky, dispatch, allowRepublish: false });
		if (signInRes.isErr()) {
			return err(signInRes.error);
		}
		// A manual server switch can complete while native sign-in or Keychain
		// writes are pending. Keep its choice and discard this stale refresh result.
		if (getPubkyDataFromStore(pubky)?.homeserver !== data.homeserver) {
			return err(i18n.t('homeservers.accountChanged'));
		}
		// Native sign-in follows the public mapping. Reuse that server's session on
		// subsequent refreshes, even if listing its grants fails this time.
		const homeserver = normalizeHomeserver(signInRes.value.homeserver);
		if (homeserver) {
			dispatch(setPubkyData({ pubky, data: { homeserver, lastKnownHomeserver: homeserver } }));
		}

		const grantsRes = await listGrants(signInRes.value.grant_secret);
		if (grantsRes.isErr()) {
			return err(grantsRes.error);
		}

		return ok({
			grants: omitSignerGrants(
				omitLocalGrants(grantsRes.value, [
					...(getPubkyDataFromStore(pubky)?.sessions ?? []).map(session => session.grant_id),
					signInRes.value.grant_id,
				]),
				pubky,
				signInRes.value.grant_secret,
			),
			sessionId: uuid(signInRes.value.grant_secret, SESSION_ID_NAMESPACE),
		});
	});
};

export const revokeAuthorizedGrant = async ({
	pubky,
	sessionId,
	grantId,
	isCurrent,
}: {
	pubky: string;
	sessionId: string;
	grantId: string;
	isCurrent: () => boolean;
}): Promise<Result<string>> => {
	if (!grantManagementBindings.revokeGrant) {
		return err(grantManagementUnavailable('revokeGrant'));
	}

	// A session on the previous homeserver can still successfully revoke there.
	const mapping = await resolveHomeserver(pubky);
	if (mapping.isErr()) return err(mapping.error);
	if (!mapping.value) return err(i18n.t('pubkyErrors.homeserverNotFound'));
	if (!isCurrent()) return err(i18n.t('grants.listChanged'));

	const matchesHomeserver = (): boolean => {
		const data = getPubkyDataFromStore(pubky);
		if (!data?.signedUp || data.sourceApp || pendingSignOuts.has(pubky)) return false;
		const session = data.sessions?.find(item => item.id === sessionId);
		if (!session || session.cleanupOnly) return false;
		return (
			normalizeHomeserver(data.homeserver) === mapping.value &&
			normalizeHomeserver(session.homeserver) === mapping.value
		);
	};
	if (!matchesHomeserver()) return err(i18n.t('homeservers.accountChanged'));

	const sessionSecretRes = await getSessionSecret({ pubky, sessionId });
	if (sessionSecretRes.isErr()) {
		return sessionSecretRes;
	}

	if (!isCurrent()) return err(i18n.t('grants.listChanged'));
	if (!matchesHomeserver()) return err(i18n.t('homeservers.accountChanged'));
	const result = await revokeGrant(sessionSecretRes.value, grantId);
	if (result.isOk() && !matchesHomeserver()) return err(i18n.t('homeservers.accountChanged'));
	return result;
};

/** The apps among `clientIds` that an approval on this device enrolled in Paykit for `pubky`. */
export const paykitEnrolledApps = async (pubky: string, clientIds: string[]): Promise<Result<string[]>> => {
	const enrolled: string[] = [];
	for (const clientId of new Set(clientIds)) {
		const res = await isDispatchAppEnrolled(clientId, pubky);
		if (res.isErr()) return err(res.error);
		if (res.value) enrolled.push(clientId);
	}
	return ok(enrolled);
};

// The more is up to the user, the later here.
const PAYKIT_REVOCATIONS = ['done', 'later', 'clock', 'outdated', 'elsewhere'] as const;
/**
 * What became of the Paykit access of apps: it is gone, a later run or another try takes it, or that
 * needs the right time on this phone, an update of Ring, or whoever manages the pubky.
 */
export type PaykitRevocation = (typeof PAYKIT_REVOCATIONS)[number];

const paykitLeft = (error: Error): PaykitRevocation => {
	if (isSignedElsewhere(error)) return 'elsewhere';
	if (isRingOutdated(error)) return 'outdated';
	return isClockOff(error) ? 'clock' : 'later';
};

/**
 * Revoke at its Dispatch the Paykit enrollment an approval on this device gave each app in
 * `clientIds`, as the caller found them enrolled with `paykitEnrolledApps` and showed the user,
 * before their Homeserver access goes: their Dispatch certificates outlive it. Unlocks the
 * identity key once, and only when there is one. Stops before each app once `isCurrent` turns
 * false.
 *
 * If that isn't done, it is kept, and the Homeserver access goes all the same: an app could run the
 * Dispatch that doesn't answer. After an error it stays.
 */
export const revokeDispatchEnrollments = async ({
	pubky,
	clientIds,
	isCurrent,
}: {
	pubky: string;
	clientIds: string[];
	isCurrent: () => boolean;
}): Promise<Result<PaykitRevocation>> => {
	const enrolled = [...new Set(clientIds)];
	if (enrolled.length === 0) return ok('done');
	try {
		await requireDeviceAuthentication(i18n.t('deviceAuth.revokePaykit', { pubky: truncatePubky(pubky) }));
	} catch (error) {
		return err(getErrorMessage(error, i18n.t('grants.revokeFailed')));
	}
	const secretKey = await getPubkySigningKey(pubky);
	if (secretKey.isErr()) return err(secretKey.error);
	let state: PaykitRevocation = 'done';
	let isKept = true;
	for (const clientId of enrolled) {
		if (!isCurrent()) return err(i18n.t('grants.listChanged'));
		const revoked = await revokeDispatchApp(clientId, pubky, secretKey.value);
		if (revoked.isOk()) continue;
		isKept &&= isRevocationKept(revoked.error);
		// The user hears what is up to them, rather than that Ring tries again.
		const left = paykitLeft(revoked.error);
		if (PAYKIT_REVOCATIONS.indexOf(left) > PAYKIT_REVOCATIONS.indexOf(state)) state = left;
	}
	// The enrollment messages describe setting Paykit up: a failed revoke gets its own.
	return isKept ? ok(state) : err(i18n.t('grants.revokeTryAgain'));
};

type HomeserverSignOutArgs = { pubky: string; homeserver: string; dispatch: Dispatch };

// These SDK restore errors refer to the grant's signed expiry, not its bearer token.
const isExpiredGrantError = (error: Error): boolean =>
	['stored grant credential has expired', 'delegated grant credential has expired'].some(message =>
		error.message.toLowerCase().includes(message),
	);

const signOutRingFromHomeserverOnce = async ({
	pubky,
	homeserver,
	dispatch,
}: HomeserverSignOutArgs): Promise<Result<HomeserverSignOutResult>> => {
	const data = getPubkyDataFromStore(pubky);
	if (!data || data.sourceApp) return err(i18n.t('sharedPubky.homeserverUnsupported'));
	if (!normalizeHomeserver(homeserver)) return err(i18n.t('pubkyErrors.homeserverNotFound'));
	if (!grantManagementBindings.listGrants || !grantManagementBindings.revokeGrant) {
		return err(grantManagementUnavailable('revokeGrant'));
	}
	const secret = await getPubkySigningKey(pubky);
	if (secret.isErr()) return err(secret.error);
	// Follow the public mapping without republishing it, including moves made in another client.
	const signedIn = await signInWithResolutionRetries(secret.value);
	if (signedIn.isErr()) return err(signedIn.error);
	const management = signedIn.value;
	const mappedHomeserver = normalizeHomeserver(management.homeserver);
	if (!mappedHomeserver) {
		const cleanup = await revokeUnsavedHomeserverSession(management.grant_secret);
		if (cleanup.isErr()) {
			const saved = await saveHomeserverSession({
				pubky,
				sessionInfo: management,
				dispatch,
				cleanupOnly: true,
			});
			if (saved.isErr()) return err(saved.error);
		}
		return err(i18n.t('pubkyErrors.homeserverNotFound'));
	}
	// Keep the temporary management grant available if any current-server operation fails.
	const saved = await saveHomeserverSession({ pubky, sessionInfo: management, dispatch });
	if (saved.isErr()) return err(saved.error);
	const records = new Map([...(data.sessions ?? []), saved.value].map(session => [session.id, session]));
	const forget = async (ids: string[]): Promise<void> => {
		for (const sessionId of ids) {
			await discardStoredSession({ pubky, sessionId, dispatch });
			records.delete(sessionId);
		}
	};
	const grants = await listGrants(management.grant_secret);
	if (grants.isErr()) return err(grants.error);
	const currentGrantIds = new Set(grants.value.map(grant => grant.grant_id));
	const currentSessions = [...records.values()].filter(session => {
		const server = normalizeHomeserver(session.homeserver);
		return server === mappedHomeserver || (!server && currentGrantIds.has(session.grant_id));
	});
	const currentSessionIds = new Set(currentSessions.map(session => session.id));

	// Other servers and unmatched legacy records use their own tokens. Uncertain failures
	// become cleanup-only records; they must not prevent the current server's sign-out.
	for (const session of [...records.values()]) {
		if (!records.has(session.id) || currentSessionIds.has(session.id)) continue;
		const token = await getSessionSecret({ pubky, sessionId: session.id });
		const cleanup = token.isErr()
			? err<string>(token.error)
			: await revokeUnsavedHomeserverSession(token.value);
		if (cleanup.isOk() || (token.isOk() && isExpiredGrantError(cleanup.error))) {
			const server = normalizeHomeserver(session.homeserver);
			const ids = server
				? [...records.values()]
						.filter(
							record =>
								record.grant_id === session.grant_id && normalizeHomeserver(record.homeserver) === server,
						)
						.map(record => record.id)
				: [session.id];
			await forget(ids);
		} else {
			records.set(session.id, { ...session, cleanupOnly: true });
			dispatch(setPubkyData({ pubky, data: { sessions: [...records.values()] } }));
		}
	}
	const forgetCurrentGrant = (grantId: string): Promise<void> =>
		forget(currentSessions.filter(session => session.grant_id === grantId).map(session => session.id));
	for (const grantId of new Set(currentSessions.map(session => session.grant_id))) {
		if (grantId === management.grant_id) continue;
		if (currentGrantIds.has(grantId)) {
			const revoked = await revokeGrant(management.grant_secret, grantId);
			if (revoked.isErr()) return err(revoked.error);
		}
		// Absence is authoritative only for records tied to this server.
		await forgetCurrentGrant(grantId);
	}
	const revokedManagement = await revokeGrant(management.grant_secret, management.grant_id);
	if (revokedManagement.isErr()) return err(revokedManagement.error);
	await forgetCurrentGrant(management.grant_id);
	const pending = [...records.values()];
	const cleared = await resetPubkySessionSecrets({
		pubky,
		...(pending.length ? { keepSessionIds: pending.map(session => session.id) } : {}),
	});
	if (cleared.isErr()) return err(cleared.error);
	dispatch(
		setPubkyData({
			pubky,
			data: {
				homeserver: mappedHomeserver,
				lastKnownHomeserver: mappedHomeserver,
				signedUp: false,
				signupToken: '',
				sessions: pending,
			},
		}),
	);
	return ok({ homeserver: mappedHomeserver, cleanupPending: pending.length > 0 });
};

/** Revoke this installation's Ring grants after draining any active grant refresh. */
export const signOutRingFromHomeserver = (
	args: HomeserverSignOutArgs,
): Promise<Result<HomeserverSignOutResult>> => {
	const pending = pendingSignOuts.get(args.pubky);
	if (pending) return pending;
	const request = withHomeserverOperation(args.pubky, () => signOutRingFromHomeserverOnce(args));
	pendingSignOuts.set(args.pubky, request);
	return request.finally(() => pendingSignOuts.delete(args.pubky));
};

export const revokeHomeserverSession = async (
	pubky: string,
	sessionId: string,
	dispatch: Dispatch,
): Promise<void> => {
	const sessionSecretRes = await getSessionSecret({ pubky, sessionId });
	if (sessionSecretRes.isErr()) {
		return;
	}
	const signOutRes = await signOut(sessionSecretRes.value);
	if (signOutRes.isErr()) {
		showToast({
			type: 'error',
			title: i18n.t('pubkyErrors.failedToSignOut'),
			description: signOutRes.error.message,
		});
		return;
	}
	await resetSessionSecret({ pubky, sessionId });
	dispatch(removeSession({ pubky, sessionId }));
};

export const signOutOfHomeserver = async (
	pubky: string,
	sessionId: string,
	dispatch: Dispatch,
): Promise<void> => {
	await revokeHomeserverSession(pubky, sessionId, dispatch);
	dispatch(setSignedUp({ pubky, signedUp: false }));
};

export const truncateStr = (str: string, displayLength: number = 5): string => {
	const minLength = displayLength * 2;

	if (str.length <= minLength) {
		return str;
	}
	return `${str.substring(0, displayLength)}...${str.substring(str.length - displayLength)}`;
};

export const truncatePubky = (pubky: string): string => {
	const res = truncateStr(pubky);
	return res.startsWith('pk:') ? res.slice(3) : res;
};

const TIMEOUT_MS = 20000;
const pendingParentGrants = new Set<string>();

export const isParentGrantPending = (authUrl: string): boolean => pendingParentGrants.has(authUrl);

export const performAuth = async ({
	pubky,
	authUrl,
	dispatch,
	approvedCapabilities,
	isParentGrant = false,
	signal,
	onDeviceAuthResult,
	beforeSign,
	onLinkSubmit,
	onParentGrantSubmit,
	dispatchEnrollment,
}: {
	pubky?: string;
	authUrl: string;
	dispatch: Dispatch;
	approvedCapabilities?: string;
	isParentGrant?: boolean;
	signal?: AbortSignal;
	onDeviceAuthResult?: (verified: boolean) => void;
	beforeSign?: () => Result<void> | void;
	/**
	 * Called right before each native call that signs a request from the Android link sheet. From then on
	 * the sheet waits for the result: a pause doesn't cancel it, but nothing is signed again after one.
	 */
	onLinkSubmit?: () => void;
	/**
	 * Called once native signing starts for a parent grant or a Dispatch enrollment: one call that
	 * can't be stopped, so from then on only its result settles the request.
	 */
	onParentGrantSubmit?: () => void;
	/**
	 * The review the user confirmed of the app's Pubky Dispatch enrollment the URL carries: approve
	 * it, then grant its access.
	 */
	dispatchEnrollment?: DispatchEnrollmentReview;
}): Promise<Result<string>> => {
	if (!pubky) return err(i18n.t('pubkyErrors.pubkyRequiredForAuth'));
	if (isParentGrant && !approvedCapabilities) return err(i18n.t('errors.failedToParseAuth'));
	// A Dispatch link is only ever approved with the review the user confirmed, never signed in
	// as a plain request.
	if (!dispatchEnrollment && isDispatchEnrollmentUrl(authUrl)) return err(i18n.t('auth.dispatchRefused.any'));
	const managed = dispatchEnrollment && refuseManagedPubky(pubky);
	if (managed) return err(managed);
	// Parent grants and Dispatch enrollments finish in one native call that outlives the sheet.
	const oneShot = isParentGrant || !!dispatchEnrollment;
	if (oneShot && isParentGrantPending(authUrl))
		return err(i18n.t(isParentGrant ? 'auth.parentApprovalInProgress' : 'auth.dispatchApprovalInProgress'));
	const request = new AbortController();
	const abort = (): void => request.abort();
	signal?.addEventListener('abort', abort, { once: true });
	if (signal?.aborted) abort();
	let linkSubmitted = false;
	let interrupted = false;
	const cancelInBackground = (): void => {
		// Android pauses the sheet to deliver another link. Once native has signed,
		// wait for its result or the network deadline, but never retry across a pause.
		if (linkSubmitted) interrupted = true;
		else if (!isDeviceAuthPromptActive(request.signal)) abort();
	};
	const subscription = AppState.addEventListener('change', state => {
		if (state === 'background' || (onLinkSubmit && state === 'inactive')) cancelInBackground();
	});
	const blurSubscription =
		Platform.OS === 'android' && isDeviceAuthRequired()
			? AppState.addEventListener('blur', cancelInBackground)
			: undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let timedOut = false;
	const startDeadline = (): void => {
		timer = setTimeout(() => {
			timedOut = true;
			abort();
		}, TIMEOUT_MS);
	};
	const linkPaused = (): boolean => !!onLinkSubmit && (interrupted || AppState.currentState !== 'active');
	const checkActive = (): void => {
		assertNotAborted(request.signal);
		if (linkPaused() || !getPubkyDataFromStore(pubky)) throw new DeviceAuthError('cancelled');
	};
	// A plain sign-in of an app that the user revoked gives it nothing until native is asked to sign it.
	let endApproval: ((isGivenNothing: boolean) => void) | undefined;
	let isSigned = false;
	try {
		if (oneShot) pendingParentGrants.add(authUrl);
		checkActive();
		const deviceAuthVerified = await requireDeviceAuthentication(
			i18n.t('deviceAuth.authorize', { pubky: truncatePubky(pubky) }),
			request.signal,
		);
		onDeviceAuthResult?.(deviceAuthVerified === true);
		checkActive();
		// The network deadline begins after the user completes the OS challenge.
		startDeadline();
		const isOnline = await waitForActiveRequest(
			checkNetworkConnection({
				displayToastIfOnline: false,
				displayToastIfOffline: false,
			}),
			request.signal,
		);
		if (!isOnline) {
			return err(i18n.t('network.offlineDescription'));
		}
		checkActive();
		const secretKeyRes = await waitForActiveRequest(getPubkySigningKey(pubky), request.signal);
		checkActive();
		if (secretKeyRes.isErr()) return err(i18n.t('pubkyErrors.failedToGetSecretKey'));
		const secretKey = secretKeyRes.value;
		// An enrollment sees to it itself.
		const [clientId] = encodedQueryValues(requestQueryOf(authUrl) ?? '', 'cid');
		if (clientId && !dispatchEnrollment)
			endApproval = await allowRevokedApp(pubky, decodeQueryComponent(clientId) ?? clientId);

		if (isParentGrant && approvedCapabilities) {
			const precheck = beforeSign?.();
			if (precheck?.isErr()) return err(precheck.error);
			checkActive();
			// Native signs and sends in one call. Only its result can settle this approval.
			clearTimeout(timer);
			onParentGrantSubmit?.();
			isSigned = true;
			const result = await authWithCapabilities(authUrl, secretKey, approvedCapabilities);
			return result.isErr() ? err(result.error) : ok('success');
		}

		if (dispatchEnrollment) {
			// The signer signs in to the Homeserver itself: sign up first, as a plain sign-in does.
			const { signedUp, homeserver } = getPubkyDataFromStore(pubky);
			if (!signedUp) {
				await waitForActiveRequest(signUpToHomeserver({ pubky, secretKey, homeserver, dispatch }), request.signal);
			}
			// It starts anew once no other call has the pubky's signer: that wait isn't the network's.
			const waitForSigner = async (): Promise<void> => {
				clearTimeout(timer);
				await waitForActiveRequest(dispatchTurn(pubky), request.signal);
				startDeadline();
			};
			await waitForSigner();
			const store = await waitForActiveRequest(
				openDispatchStore(pubky, secretKey, waitForSigner),
				request.signal,
			);
			if (store.isErr()) return err(store.error);
			const precheck = beforeSign?.();
			if (precheck?.isErr()) return err(precheck.error);
			checkActive();
			// Native enrolls, signs, posts the claim and grants in one call. Only its result can
			// settle this approval: no deadline, dismissal or background cancels it from here.
			clearTimeout(timer);
			onParentGrantSubmit?.();
			const approved = await approveDispatchEnrollment(
				authUrl,
				pubky,
				secretKey,
				store.value,
				dispatchEnrollment,
			);
			// While the key is unlocked: finish approvals an earlier failure interrupted.
			if (approved.isOk()) resumeDispatch(pubky, secretKey).catch(() => undefined);
			return approved;
		}

		const authPromise = (async (): Promise<Result<string>> => {
			const pubkyData = getPubkyDataFromStore(pubky);
			const { signedUp, homeserver } = pubkyData;
			let republishedDuringSignup = false;
			if (!signedUp) {
				const signUpRes = await signUpToHomeserver({
					pubky,
					secretKey,
					homeserver,
					dispatch,
				});
				republishedDuringSignup = signUpRes.isOk();
			}
			checkActive();
			const preSignError = (): Result<string> | null => {
				if (!beforeSign) return null;
				const precheck = beforeSign();
				return precheck?.isErr() ? err(precheck.error) : null;
			};
			const authorize = async (): Promise<Result<string> | Result<string[]>> => {
				checkActive();
				try {
					linkSubmitted = !!onLinkSubmit;
					onLinkSubmit?.();
					isSigned = true;
					return await (approvedCapabilities === undefined
						? auth(authUrl, secretKey)
						: authWithCapabilities(authUrl, secretKey, approvedCapabilities));
				} finally {
					linkSubmitted = false;
				}
			};
			const precheckErr = preSignError();
			if (precheckErr) {
				return precheckErr;
			}
			const authRes = await authorize();
			if (authRes.isErr()) {
				checkActive();
				const signInRes = await signInToHomeserver({
					pubky,
					homeserver,
					dispatch,
					secretKey,
				});
				checkActive();
				if (signInRes.isErr()) {
					return err(getErrorMessage(signInRes.error, i18n.t('errors.signInFailed')));
				}
				const retryPrecheckErr = preSignError();
				if (retryPrecheckErr) {
					return retryPrecheckErr;
				}
				const authRetryRes = await authorize();
				if (authRetryRes.isErr()) {
					checkActive();
					console.error('Error processing auth:', authRes.error);
					return err(getErrorMessage(authRes.error, i18n.t('errors.failedToProcessAuth')));
				}
			}
			// A submitted link already succeeded. Report it without starting new signed work while paused.
			if (linkPaused()) {
				if (!getPubkyDataFromStore(pubky)) throw new DeviceAuthError('cancelled');
				return ok('success');
			}
			checkActive();
			if (!republishedDuringSignup && homeserver) {
				republishHomeserver({ pubky, secretKey, homeserver, dispatch });
			}
			// While the key is unlocked: finish interrupted Dispatch approvals and run the signer's
			// periodic work. It does nothing for an identity this device hasn't enrolled.
			resumeDispatch(pubky, secretKey).catch(() => undefined);
			return ok('success');
		})();

		const wait = onLinkSubmit ? waitForRequestOrAbort : waitForActiveRequest;
		return await wait(authPromise, request.signal);
	} catch (error: unknown) {
		if (timedOut) return err(i18n.t('auth.timeoutError'));
		if (error instanceof DeviceAuthError) return err(error);
		console.error('Auth Error:', error);
		const errorMessage = error instanceof Error ? error.message : i18n.t('pubkyErrors.authorizationError');
		return err(`Auth Error: ${errorMessage}`);
	} finally {
		if (oneShot) pendingParentGrants.delete(authUrl);
		clearTimeout(timer);
		signal?.removeEventListener('abort', abort);
		subscription.remove();
		blurSubscription?.remove();
		endApproval?.(!isSigned);
	}
};
