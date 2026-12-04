/** Sign-in reached the homeserver, and it has no account for the key (HTTP 404). */
export class NoAccountError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'NoAccountError';
	}
}

/** The SDK formats HTTP errors as "Server responded with an error: {status} - {message}". */
export const isNoAccountResponse = (message: string): boolean =>
	/Server responded with an error:\s*404 Not Found\b/.test(message);
