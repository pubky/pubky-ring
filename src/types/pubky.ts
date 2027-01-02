import type { GrantInfo as NativeGrantInfo } from '@synonymdev/react-native-pubky';

export interface PubkySession {
	id: string;
	grant_id: string;
	capabilities: string[];
	created_at: number;
	// Retained only to retry a failed revocation, never used as an active session.
	cleanupOnly?: boolean;
	// Missing on legacy records; the pubky's current server is not a safe substitute.
	homeserver?: string;
}

export interface GrantInfo extends Omit<NativeGrantInfo, 'kind'> {
	// Older grant lists contain only direct grants and omit this field.
	kind?: NativeGrantInfo['kind'];
}

/**
 * What is open with a pubky's Dispatch signer. `other`: another app or phone manages the pubky.
 * `takeover-failed`: the user wanted this Ring to manage it, and that failed or was interrupted.
 * Ring tries it once more at its next start, then it is `other` again. `lost`: the Dispatch lost the
 * pubky's account for good, and only the user has it started again. `retry`, `clock` and
 * `failed`: this Ring couldn't set its signer up again, or was closed while it did or during that
 * second try. Also `retry` when it did, but couldn't keep the signer's new ID. At the next sign-in or
 * approval, or when it is opened and a run is due, it finds out whether it manages the pubky, and which
 * apps have to connect again.
 */
export type DispatchNotice = 'other' | 'takeover-failed' | 'lost' | 'restore' | 'retry' | 'clock' | 'failed';

export type RevokedApp = { clientId: string; grantIds: string[] };

export interface Pubky {
	name: string;
	homeserver: string;
	// Account verified when Ring last signed out; distinct from a default/draft selection.
	lastKnownHomeserver?: string;
	signedUp: boolean;
	signupToken: string;
	image: string;
	sessions: PubkySession[];
	backupPreference: EBackupPreference;
	isBackedUp: boolean;
	// Set when another app owns the key and Ring only holds a reference to it.
	sourceApp?: string;
	dispatchNotice?: DispatchNotice;
	// That notice (`other`) has yet to be checked: it is only what the pubky's record said, whose signature
	// Ring doesn't check, or Ring asked again and has no answer, or no run named yet what ended with that. The
	// next run asks.
	dispatchNoticeUnchecked?: boolean;
	// Whether it isn't native's answer: the pubky's record said so, or taking the pubky over failed.
	dispatchNoticeUnsure?: boolean;
	// The ID, in hex, of the signer that managed the pubky when the user last asked for this Ring to do so, if that
	// was known. Ring goes on with that after an interruption only in place of this one.
	dispatchTakeOverFrom?: string;
	// When an approval or a revocation was last kept for a later run of the signer.
	dispatchKeptAt?: number;
	// Why approvals ended that were kept, by the App ID, until the user was told: native's code and the app it
	// names, or nothing when the user only has to try again. Several apps can have the same client ID.
	dispatchEnded?: { [appId: string]: string };
	// The user was told that what is kept needs an update of Ring. Not of what is kept after that. `false` once a
	// run found so, until the user was told or a run went through.
	dispatchOutdatedTold?: boolean;
	// No run of the signer went through since then, or found that none can. One that did may have left it open
	// all the same.
	dispatchKeptUntried?: boolean;
	// Client IDs of the apps whose Paykit revocation may be open: the Dispatch hasn't said yet that it
	// took it. Authorized Apps lists them until it did.
	dispatchRevoking?: string[];
	// The apps the user revoked while the Dispatch has yet to take it. Until then an app that has the pubky's key
	// can sign itself in again: these are the grants that Ring found before its last try. They go, too, unless
	// the user approves the app anew.
	dispatchRevokedApps?: RevokedApp[];
	// Client IDs of the apps that lost their Paykit access when the signer was set up again, until the user
	// connects them again.
	dispatchReconnect?: string[];
	// The user had an account started again that the Dispatch lost, and has yet to hear which apps couldn't be
	// kept: those in `dispatchReconnect`. It has none until native names them.
	dispatchReconnectUntold?: boolean;
	// The user was asked whether Ring should manage the pubky instead of Bitkit. Ring asks once.
	manageInRingAsked?: boolean;
}

export interface Homeserver {
	name: string;
	publicKey: string;
}

export type THomeservers = {
	[publicKey: string]: Homeserver;
};

export type ISetPubkyData = Partial<Pubky>;

/**
 * A session of a deleted pubky whose secret the keychain still holds. Without an ID: the sessions that
 * are still to be looked up there.
 */
export type SessionToClear = { pubky: string; sessionId?: string };

export interface PubkyState {
	pubkys: TPubkys;
	sessionsToClear: SessionToClear[];
	homeservers: THomeservers;
	preferredHomeserver?: string;
	deepLink: string;
	/** How many actions are running for a pubky. */
	processing: { [key: string]: number };
}

export type TPubkys = {
	[key: string]: Pubky;
};

export interface IKeychainData {
	secretKey: string;
	mnemonic: string;
}

export enum EBackupPreference {
	recoveryPhrase = 'recoveryPhrase',
	encryptedFile = 'encryptedFile',
	unknown = 'unknown',
}

export type TProfile = {
	name: string;
	bio: string;
	image: string;
	links: {
		title: string;
		url: string;
	}[];
};
