import { NativeModules } from 'react-native';
import { getPublicKeyFromSecretKey } from '@synonymdev/react-native-pubky';
import { err, ok, Result } from '@synonymdev/result';

export type TExternalPubky = {
	pubky: string;
	sourceApp: string;
};

export type TBitkitApp = {
	appId: string;
	clientId: string;
};

const SECRET_KEY_PATTERN = /^[0-9a-f]{64}$/;

const SharedPubky = NativeModules.SharedPubky;

/**
 * Lists the pubkys other apps published to the shared store.
 * An ok result is authoritative (an empty array means there definitively are none),
 * an err means the shared store could not be read.
 */
export const listExternalPubkys = async (): Promise<Result<TExternalPubky[]>> => {
	if (!SharedPubky) {
		return err('SharedPubky native module unavailable');
	}
	try {
		return ok(await SharedPubky.listExternal());
	} catch (e) {
		return err(JSON.stringify(e));
	}
};

/**
 * Reads the secret key of a pubky owned by another app, just in time for signing.
 * The secret is only returned if it is 64 lowercase hex characters and derives the requested pubky.
 */
export const getExternalSecretKey = async (pubky: string, sourceApp: string): Promise<Result<string>> => {
	try {
		const secretKey = await SharedPubky.getExternalSecret(pubky, sourceApp);
		if (!SECRET_KEY_PATTERN.test(secretKey)) {
			return err('Shared record is missing or malformed');
		}
		const pubkyRes = await getPublicKeyFromSecretKey(secretKey);
		if (pubkyRes.isErr() || pubkyRes.value.public_key !== pubky) {
			return err('Shared record does not belong to this pubky');
		}
		return ok(secretKey);
	} catch (e) {
		return err(JSON.stringify(e));
	}
};

/**
 * The IDs, 16 bytes in hex, that the Bitkit apps on this phone sign with for `pubky`, a pubky of
 * Ring in z-base-32. Empty when none does, undefined when that can't be read.
 */
export const listBitkitSignerIds = async (pubky: string): Promise<string[] | undefined> => {
	try {
		const signerIds: unknown[] = (await SharedPubky?.getBitkitSignerIds(pubky)) ?? [];
		return signerIds.filter(id => typeof id === 'string');
	} catch {
		return undefined;
	}
};

/**
 * The App ID at the Dispatch, 16 bytes in hex, and the client ID of each Bitkit app on this phone that
 * uses `pubky`, a pubky of Ring in z-base-32. Empty when none does, or it can't be read.
 */
export const listBitkitApps = async (pubky: string): Promise<TBitkitApp[]> => {
	try {
		const apps: (Partial<TBitkitApp> | null)[] = (await SharedPubky?.getBitkitApps(pubky)) ?? [];
		return apps.flatMap(app => (app?.appId && app.clientId ? [{ appId: app.appId, clientId: app.clientId }] : []));
	} catch {
		return [];
	}
};

/** Removals report failures: nothing retries them, so a leftover record would stay readable by other apps. */
const removeOwnedRecords = async (remove: () => Promise<void>): Promise<Result<void>> => {
	try {
		await remove();
		return ok(undefined);
	} catch (e) {
		return err(JSON.stringify(e));
	}
};

/** Publishing is best effort: every app start publishes again, so failures never throw. */
export const publishOwnedPubky = async (pubky: string, secretKey: string): Promise<void> => {
	try {
		await SharedPubky?.setOwned(pubky, secretKey);
	} catch (e) {
		console.log('Failed to update the shared pubky records', e);
	}
};

export const unpublishOwnedPubky = (pubky: string): Promise<Result<void>> =>
	removeOwnedRecords(() => SharedPubky?.removeOwned(pubky));

export const unpublishAllOwnedPubkys = (): Promise<Result<void>> =>
	removeOwnedRecords(() => SharedPubky?.removeAllOwned());

export const filterUnadoptedExternal = (external: TExternalPubky[], pubkys: string[]): TExternalPubky[] =>
	external.filter(({ pubky }) => !pubkys.includes(pubky));
