/** Sign-in reached the homeserver, and it has no account for the key (HTTP 404). */
export class NoAccountError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'NoAccountError';
	}
}

/** The SDK reports HTTP failures as text, e.g. "Server responded with an error: 404 Not Found". */
export const isNoAccountResponse = (message: string): boolean => /\b404 Not Found\b/.test(message);
