/** Sign-in reached the homeserver, and it has no account for the key (HTTP 404). */
export class NoAccountError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'NoAccountError';
	}
}

/**
 * The SDK formats HTTP errors as:
 * `[Failed to sign in: ][Request failed: ]Server responded with an error: {status} - {body}`.
 * Anchor to the outer prefix so a non-404 response body quoting a 404 error cannot match.
 */
const NO_ACCOUNT_RESPONSE_RE =
	/^(?:(?:Failed to sign in|Request failed|Authentication error):\s*)*Server responded with an error:\s*404 Not Found\b/;

export const isNoAccountResponse = (message: string): boolean => NO_ACCOUNT_RESPONSE_RE.test(message.trim());
