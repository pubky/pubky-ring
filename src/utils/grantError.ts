import i18n from '../i18n';

// These say what the user can do. Any other error is a technical one, as of the network or the Keychain.
const USER_TEXTS = [
	'homeservers.signInRequired',
	'homeservers.accountChanged',
	'pubkyErrors.homeserverNotFound',
	'auth.dispatchPending.clock',
	'grants.listChanged',
] as const;

/**
 * What the user reads when the authorized apps can't be loaded or revoked: `fallback` for a technical
 * error, which goes to the log with what `failed`.
 */
export const getGrantError = ({ message }: Error, failed: string, fallback: string): string => {
	if (USER_TEXTS.some(key => i18n.t(key) === message)) return message;
	console.warn(`${failed}:`, message);
	return fallback;
};
