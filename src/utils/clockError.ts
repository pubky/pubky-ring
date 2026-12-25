import { err, type Result } from '@synonymdev/result';
import i18n from '../i18n';

/**
 * How the homeserver refuses what this phone signed more than three minutes off the homeserver's own time.
 * The SDK puts before it what failed. Anchored, so that no other answer that quotes it matches.
 */
const CLOCK_OFF_RESPONSE_RE =
	/^(?:(?:Failed to sign in|Failed to import session|Request failed|Authentication error):\s*)*Server responded with an error:\s*401 Unauthorized - Invalid PoP proof: PoP timestamp out of range\b/;

/** `result`, with a text for the user in place of the homeserver's answer that this phone's clock is off. */
export const withClockText = <T>(result: Result<T>): Result<T> =>
	result.isErr() && CLOCK_OFF_RESPONSE_RE.test(result.error.message.trim())
		? err(i18n.t('auth.dispatchPending.clock'))
		: result;
