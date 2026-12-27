import i18n from '../i18n';

// These say what the user can do. Any other error is a technical one, as of the network or the Keychain.
const GRANT_LIST_ERRORS = [
	'homeservers.signInRequired',
	'homeservers.accountChanged',
	'pubkyErrors.homeserverNotFound',
	'auth.dispatchPending.clock',
] as const;

/** What the user reads when the authorized apps can't be loaded: `fallback` for a technical error, which is logged. */
export const getGrantListError = ({ message }: Error, fallback: string): string => {
	if (GRANT_LIST_ERRORS.some(key => i18n.t(key) === message)) return message;
	console.warn('Failed to load the authorized apps:', message);
	return fallback;
};
