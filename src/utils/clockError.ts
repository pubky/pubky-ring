import { err, type Result } from '@synonymdev/result';
import type { PubkyErrorKind } from '@synonymdev/react-native-pubky';
import i18n from '../i18n';

/**
 * The homeserver's body when a Proof-of-Possession proof was signed more than three minutes off
 * the homeserver's own time.
 */
const POP_TIMESTAMP_OUT_OF_RANGE_RE = /^Invalid PoP proof: PoP timestamp out of range\b/;

/**
 * How the homeserver refuses what this phone signed more than three minutes off the homeserver's own time.
 * The SDK puts before it what failed. Anchored, so that no other answer that quotes it matches.
 */
const CLOCK_OFF_RESPONSE_RE =
	/^(?:(?:Failed to sign in|Failed to import session|Failed to revalidate session|Request failed|Authentication error):\s*)*Server responded with an error:\s*401 Unauthorized - Invalid PoP proof: PoP timestamp out of range\b/;

type TypedPubkyErrorLike = Error & {
	kind?: PubkyErrorKind;
	status?: number;
};

/** Raised by `withClockText` when the homeserver rejected a request because this phone's clock is off. */
export class ClockOffError extends Error {
	constructor(message = i18n.t('auth.dispatchPending.clock')) {
		super(message);
		this.name = 'ClockOffError';
	}
}

/** Whether `error` is a homeserver rejection for a Proof-of-Possession timestamp outside the allowed skew. */
export const isClockOffError = (error: Error): boolean => {
	if (error instanceof ClockOffError) return true;
	const { kind, status } = error as TypedPubkyErrorLike;
	if (kind === 'server') {
		return status === 401 && POP_TIMESTAMP_OUT_OF_RANGE_RE.test(error.message.trim());
	}
	if (kind !== undefined && kind !== 'unknown') return false;
	return CLOCK_OFF_RESPONSE_RE.test(error.message.trim());
};

/** `result`, with a text for the user in place of the homeserver's answer that this phone's clock is off. */
export const withClockText = <T>(result: Result<T>): Result<T> => {
	if (!result.isErr() || result.error instanceof ClockOffError) return result;
	return isClockOffError(result.error) ? err(new ClockOffError()) : result;
};
