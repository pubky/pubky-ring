import type { Dispatch } from 'redux';
import type { Pubky } from '../../types/pubky';
import { setPubkyData } from '../../store/slices/pubkysSlice';
import { getPubkySecretKey, signInToHomeserver, signInToOtherHomeserver, signUpToHomeserver } from '../pubky';
import { normalizeHomeserver } from '../homeservers';
import { HomeserverChangedError } from '../homeserverChangedError';
import { NoAccountError, isNoAccountResponse } from '../noAccountError';
import { resolveHomeserver } from '../resolveHomeserver';

interface SubmitEditPubkyArgs {
	pubky: string;
	storedPubkyData?: Pubky;
	name: string;
	/** Name to store when `name` is empty. Called at the final write, so it sees pubkys added meanwhile. */
	getDefaultName?: () => string;
	homeserver: string;
	signupToken: string;
	/** Sign in to an existing account on `homeserver` instead of signing up. Repoints the key's record. */
	signInExisting?: boolean;
	linkedHomeserver?: string;
	dispatch: Dispatch;
}

type SubmitEditPubkyResult =
	| { success: true }
	| { success: false; type: 'homeserverChanged'; homeserver: string }
	| {
			success: false;
			type: 'secretKey' | 'signup' | 'signin' | 'otherSignin';
			message?: string;
			/** The selected homeserver answered sign-in with "no account" for this key. */
			noAccount?: boolean;
	  };

export const submitEditPubky = async ({
	pubky,
	storedPubkyData,
	name,
	getDefaultName,
	homeserver,
	signupToken,
	signInExisting = false,
	linkedHomeserver,
	dispatch,
}: SubmitEditPubkyArgs): Promise<SubmitEditPubkyResult> => {
	const finalName = (): string => name.trim() || getDefaultName?.() || '';
	const storedHomeserver =
		normalizeHomeserver(storedPubkyData?.homeserver ?? '') ?? storedPubkyData?.homeserver ?? '';
	const selectedHomeserver = normalizeHomeserver(homeserver) ?? homeserver.trim();
	if (storedPubkyData?.sourceApp) {
		dispatch(setPubkyData({ pubky, data: { name: finalName() } }));
		return { success: true };
	}
	if (storedPubkyData?.signedUp && storedHomeserver === selectedHomeserver) {
		dispatch(
			setPubkyData({ pubky, data: { name: finalName(), homeserver: storedHomeserver, signupToken: '' } }),
		);
		return { success: true };
	}
	if (!selectedHomeserver) {
		// Signing out is a separate confirmed action, never an effect of Save.
		if (storedPubkyData?.signedUp || storedPubkyData?.sessions?.some(session => !session.cleanupOnly)) {
			return { success: false, type: 'signup' };
		}

		dispatch(
			setPubkyData({ pubky, data: { name: finalName(), homeserver: '', signupToken: '', signedUp: false } }),
		);
		return { success: true };
	}
	if (!normalizeHomeserver(selectedHomeserver)) return { success: false, type: 'signup' };
	const secretKeyRes = await getPubkySecretKey(pubky, { includeMnemonic: false });
	if (secretKeyRes.isErr()) return { success: false, type: 'secretKey', message: secretKeyRes.error.message };
	const secretKey = secretKeyRes.value.secretKey;
	const previousHomeserver = normalizeHomeserver(linkedHomeserver);
	const reconnecting = previousHomeserver === selectedHomeserver;
	if (signInExisting && !reconnecting) {
		const signInRes = await signInToOtherHomeserver({
			pubky,
			homeserver: selectedHomeserver,
			secretKey,
			dispatch,
		});
		if (signInRes.isErr()) {
			return {
				success: false,
				type: 'otherSignin',
				message: signInRes.error.message,
				noAccount: signInRes.error instanceof NoAccountError,
			};
		}
		dispatch(
			setPubkyData({ pubky, data: { name: finalName(), homeserver: selectedHomeserver, signupToken: '' } }),
		);
		return { success: true };
	}
	const connectionRes = reconnecting
		? await signInToHomeserver({
				pubky,
				homeserver: selectedHomeserver,
				secretKey,
				dispatch,
				allowRepublish: false,
			})
		: await signUpToHomeserver({
				pubky,
				homeserver: selectedHomeserver,
				signupToken,
				secretKey,
				dispatch,
			});
	if (connectionRes.isErr()) {
		if (reconnecting && connectionRes.error instanceof HomeserverChangedError) {
			return { success: false, type: 'homeserverChanged', homeserver: connectionRes.error.homeserver };
		}
		const message = connectionRes.error.message;
		if (reconnecting && isNoAccountResponse(message)) {
			// Sign-in follows the live record. Only blame the selected homeserver if the record still names it.
			const current = await resolveHomeserver(pubky);
			if (current.isOk() && current.value && current.value !== selectedHomeserver) {
				return { success: false, type: 'homeserverChanged', homeserver: current.value };
			}
			return {
				success: false,
				type: 'signin',
				message,
				noAccount: current.isOk() && current.value === selectedHomeserver,
			};
		}
		return { success: false, type: reconnecting ? 'signin' : 'signup', message };
	}
	// Both operations store their management session. Never retry signup after a sign-in failure.
	dispatch(
		setPubkyData({ pubky, data: { name: finalName(), homeserver: selectedHomeserver, signupToken: '' } }),
	);
	return { success: true };
};
