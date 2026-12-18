import type { Pubky } from '../types/pubky';
import { PASSKEY_KNOWN_RP_IDS, PASSKEY_SNAPSHOT_VERSION } from './config';

export interface PasskeySnapshotIdentity {
	/** z-base-32 public key, no `pk:` prefix. Also the WebAuthn userHandle. */
	pubky: string;
	/** Redux store key, used to look up the secret. */
	storeKey: string;
	name: string;
	/** The name Ring shows for this pubky (getPubkyName), so the iOS consent sheet matches the app. */
	displayName?: string;
	/** Set for pubkys imported from another app (Bitkit), whose secret Ring fetches from that app. */
	sourceApp?: string;
	/** Compact base64 thumbnail for the iOS credential provider extension's RingAvatar. */
	avatarBase64?: string;
}

/**
 * Non-secret data the native providers need before Ring's JS runs: who can
 * sign in, and whether consent can be skipped. Secrets stay in the keychain.
 */
export interface PasskeySnapshot {
	version: number;
	autoAuth: boolean;
	requireDeviceAuth: boolean;
	/** Settings > Always show authorization details: the consent sheet opens on its details view. */
	alwaysShowAuthDetails?: boolean;
	knownRpIds: string[];
	identities: PasskeySnapshotIdentity[];
}

export const toZ32 = (pubky: string): string => pubky.replace(/^pk:/, '');

export const buildPasskeySnapshot = ({
	pubkys,
	autoAuth,
	requireDeviceAuth,
	alwaysShowAuthDetails = false,
	displayNames = {},
	avatarBase64ByKey = {},
	knownRpIds = PASSKEY_KNOWN_RP_IDS,
}: {
	pubkys: Record<string, Pubky>;
	autoAuth: boolean;
	requireDeviceAuth: boolean;
	alwaysShowAuthDetails?: boolean;
	/** Display names by store key. */
	displayNames?: Record<string, string>;
	/** Compact base64 avatar thumbnails by store key (iOS extension only). */
	avatarBase64ByKey?: Record<string, string>;
	knownRpIds?: string[];
}): PasskeySnapshot => ({
	version: PASSKEY_SNAPSHOT_VERSION,
	autoAuth,
	requireDeviceAuth,
	alwaysShowAuthDetails,
	knownRpIds,
	identities: Object.entries(pubkys)
		.map(([storeKey, pubky]) => ({
			pubky: toZ32(storeKey),
			storeKey,
			name: pubky.name ?? '',
			...(displayNames[storeKey] ? { displayName: displayNames[storeKey] } : {}),
			...(pubky.sourceApp ? { sourceApp: pubky.sourceApp } : {}),
			...(avatarBase64ByKey[storeKey] ? { avatarBase64: avatarBase64ByKey[storeKey] } : {}),
		}))
		.sort((a, b) => a.pubky.localeCompare(b.pubky)),
});
