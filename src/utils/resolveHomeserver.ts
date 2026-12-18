import { getHomeserver } from '@synonymdev/react-native-pubky';
import { err, ok, type Result } from '@synonymdev/result';
import { normalizeHomeserver } from './homeservers';

/** An absent public mapping is distinct from a failed lookup. Never publish during discovery. */
export const resolveHomeserver = async (pubky: string): Promise<Result<string | undefined>> => {
	try {
		const result = await getHomeserver(pubky);
		if (result.isErr()) {
			// pubky-core-ffi reports Ok(None) using this exact error message.
			if (result.error.message === 'No homeserver found for this public key') return ok(undefined);
			return err(result.error);
		}
		const homeserver = normalizeHomeserver(result.value);
		return homeserver ? ok(homeserver) : err('Invalid homeserver lookup response');
	} catch (error) {
		return err(error instanceof Error ? error : new Error(String(error)));
	}
};

// Cold Pkarr clients can transiently miss a published record before DHT/relays settle
// (upstream: pubky/pubky-homeserver#907).
export const PKARR_RESOLVE_RETRY_DELAYS_MS = [1500, 3000];

const delay = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

const describeLookup = (result: Result<string | undefined>): string => {
	if (result.isErr())
		return `error: ${result.error instanceof Error ? result.error.message : String(result.error)}`;
	return result.value ? `found ${result.value}` : 'no record';
};

// Kept in release builds so CI logcat shows whether a lookup missed a fresh record.
const logLookup = (pubky: string, attempt: number, result: Result<string | undefined>): void => {
	console.log(`[homeserver-lookup] ${pubky} attempt ${attempt}: ${describeLookup(result)}`);
};

/** Retries a missed or failed lookup, so a just-published record is not mistaken for no account. */
export const resolveHomeserverWithRetries = async (
	pubky: string,
	delaysMs: readonly number[] = PKARR_RESOLVE_RETRY_DELAYS_MS,
): Promise<Result<string | undefined>> => {
	let result = await resolveHomeserver(pubky);
	logLookup(pubky, 1, result);
	for (const [index, waitMs] of delaysMs.entries()) {
		if (result.isOk() && result.value) break;
		await delay(waitMs);
		result = await resolveHomeserver(pubky);
		logLookup(pubky, index + 2, result);
	}
	return result;
};
