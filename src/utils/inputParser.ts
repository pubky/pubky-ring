/**
 * Unified Input Parser
 *
 * This module provides a single entry point for parsing all input types:
 * - Deeplinks (pubkyring://, pubkyauth://)
 * - QR codes (scanned data)
 * - Clipboard content (pasted data)
 *
 * All input sources converge here to produce a standardized ParsedInput object
 * that can be routed to the appropriate action handler.
 */

import { parseDeepLink, PubkyDeepLinkDetails } from '@synonymdev/react-native-pubky';
import { mnemonicPhraseToKeypair, getPublicKeyFromSecretKey } from '@synonymdev/react-native-pubky';
import { EBackupPreference } from '../types/pubky';
import { parseRequestExpectedSigner } from './expectedSigner';

// Input source types
export type InputSource = 'deeplink' | 'scan' | 'clipboard';

// Action types that can be performed
export enum InputAction {
	Auth = 'auth',
	Import = 'import',
	Migrate = 'migrate',
	Signup = 'signup',
	DirectSignup = 'direct_signup',
	Invite = 'invite',
	HomeserverSignIn = 'homeserver_signin',
	Unknown = 'unknown',
}

// Signup parameters extracted from signup deeplinks
export interface SignupParams {
	homeserver: string;
	inviteCode: string;
	relay: string;
	secret?: string;
	caps: string[];
	kind?: 'signup' | 'signup_grant';
	clientId?: string;
	clientPublicKey?: string;
	approvalFormat?: 'bare_grant' | 'signed_approval_v1';
	ephemeralPublicKey?: string;
	xCallback?: XCallbackParams;
}

// Direct signup parameters extracted from direct_signup deeplinks
export interface DirectSignupParams {
	homeserver: string;
	inviteCode: string;
	xCallback?: XCallbackParams;
}

// x-callback-url parameters for inter-app communication
export interface XCallbackParams {
	xSource?: string;
	xSuccess?: string;
	xError?: string;
	xCancel?: string;
}

// Auth parameters extracted from auth URLs
export interface AuthParams {
	relay: string;
	secret?: string;
	caps: string[];
	// Auth intent from pubky 0.9.1 deep links. Legacy pubkyauth:///?... URLs
	// are 'signin'. Well-formed signup links (with an hs param) are routed to
	// InputAction.Signup instead, so 'signup' here means a malformed signup
	// link that was missing its homeserver.
	kind?: 'signin' | 'signup' | 'signin_grant' | 'signup_grant' | 'parent_grant';
	homeserver?: string;
	signupToken?: string;
	// z32 pubky required by a signin_grant link's `spk`: only this pubky may
	// approve, so Ring opens it without the picker or refuses the request.
	expectedSigner?: string;
	xCallback?: XCallbackParams;
}

// Import parameters for recovery phrases and secret keys
export interface ImportParams {
	data: string;
	backupPreference: EBackupPreference;
}

// Invite parameters
export interface InviteParams {
	inviteCode: string;
	xCallback?: XCallbackParams;
}

// Migrate parameters for multi-key migration QR codes
export interface MigrateParams {
	index: number;
	total: number;
	key: string;
}

// Union type for all action data
export type ActionData =
	| { action: InputAction.Auth; params: AuthParams; rawUrl: string }
	| { action: InputAction.Import; params: ImportParams }
	| { action: InputAction.Migrate; params: MigrateParams }
	| { action: InputAction.Signup; params: SignupParams }
	| { action: InputAction.DirectSignup; params: DirectSignupParams }
	| { action: InputAction.Invite; params: InviteParams }
	| { action: InputAction.HomeserverSignIn; params: { url: string } }
	| { action: InputAction.Unknown; params: { rawData: string } };

// The standardized parsed input type
export interface ParsedInput {
	action: InputAction;
	data: ActionData;
	source: InputSource;
	rawInput: string;
}

/**
 * Formats raw import data by normalizing it for validation
 */
export const formatImportData = (data: string): string => {
	if (!data) return '';

	let formatted = data.trim();

	// Decode URL encoding if present
	if (formatted.includes('://') || formatted.includes('%20')) {
		try {
			formatted = decodeURIComponent(formatted);
		} catch {
			// Continue with original if decoding fails
		}
	}

	// Remove custom protocol prefixes
	formatted = formatted.replace(/^pubkyring:\/\//, '');
	formatted = formatted.replace(/^pubkyauth:\/\//, '');

	// Normalize word separators to spaces (for recovery phrases)
	formatted = formatted.replace(/[-_+]+/g, ' ');

	return formatted;
};

/**
 * Validates and determines the backup preference for import data
 */
const validateImportData = async (
	data: string,
): Promise<{ isValid: boolean; backupPreference: EBackupPreference }> => {
	const formatted = formatImportData(data);

	// Check if it's a valid mnemonic phrase
	const mnemonicRes = await mnemonicPhraseToKeypair(formatted);
	if (mnemonicRes.isOk()) {
		return { isValid: true, backupPreference: EBackupPreference.recoveryPhrase };
	}

	// Check if it's a valid encrypted secret key
	const secretKeyRes = await getPublicKeyFromSecretKey(formatted);
	if (secretKeyRes.isOk()) {
		return { isValid: true, backupPreference: EBackupPreference.encryptedFile };
	}

	return { isValid: false, backupPreference: EBackupPreference.unknown };
};

/**
 * Parses invite code from a URL
 * Pattern: /invite/XXXX-XXXX-XXXX or invite/XXXX-XXXX-XXXX
 */
const parseInviteCodeFromUrl = (url: string): string | null => {
	const invitePattern = /(?:^|\/)invite\/([A-Za-z0-9]{4}-[A-Za-z0-9]{4}-[A-Za-z0-9]{4})/;
	const match = url.match(invitePattern);
	return match ? match[1] : null;
};

/**
 * Checks if a string is a valid invite code format
 */
const isValidInviteCode = (code: string): boolean => {
	return /^[A-Za-z0-9]{4}-[A-Za-z0-9]{4}-[A-Za-z0-9]{4}$/i.test(code);
};

/**
 * Extracts x-callback-url parameters from a still-encoded query string.
 *
 * Operates on the raw, encoded query so that callback URLs containing inner
 * '?', '=', or '&' (encoded as %3F, %3D, %26) are captured verbatim and
 * decoded exactly once. Apps like Bitkit verify a nonce in the callback URL
 * they originally supplied, so the URL must round-trip byte-for-byte after a
 * single decode.
 *
 * Supports legacy `callback` parameter as fallback for `x-success`.
 */
export const extractXCallbackParams = (encodedQueryString: string): XCallbackParams | undefined => {
	const getRawValue = (key: string): string | undefined => {
		// Match `key=...` at start, or `?key=...`, or `&key=...`, capturing up to
		// the next `&` or end of string. Keys are fixed identifiers (letters and
		// dashes); safe to interpolate without escape.
		const re = new RegExp(`(?:^|[?&])${key}=([^&]*)`);
		const m = encodedQueryString.match(re);
		return m ? m[1] : undefined;
	};

	const safeDecode = (s: string): string => {
		try {
			return decodeURIComponent(s);
		} catch {
			return s;
		}
	};

	const xSuccessRaw = getRawValue('x-success');
	const xErrorRaw = getRawValue('x-error');
	const xCancelRaw = getRawValue('x-cancel');
	const xSourceRaw = getRawValue('x-source');
	const callbackRaw = getRawValue('callback');

	const successRaw = xSuccessRaw ?? callbackRaw;

	if (
		successRaw === undefined &&
		xErrorRaw === undefined &&
		xCancelRaw === undefined &&
		xSourceRaw === undefined
	) {
		return undefined;
	}

	return {
		xSuccess: successRaw !== undefined ? safeDecode(successRaw) : undefined,
		xError: xErrorRaw !== undefined ? safeDecode(xErrorRaw) : undefined,
		xCancel: xCancelRaw !== undefined ? safeDecode(xCancelRaw) : undefined,
		xSource: xSourceRaw !== undefined ? safeDecode(xSourceRaw) : undefined,
	};
};

const xCallbackFromDeepLink = (details: PubkyDeepLinkDetails): XCallbackParams | undefined => {
	const parsed = {
		xSuccess: details.x_success,
		xError: details.x_error,
		xCancel: details.x_cancel,
		xSource: details.x_source,
	};

	if (parsed.xSuccess || parsed.xError || parsed.xCancel || parsed.xSource) {
		return parsed;
	}

	return undefined;
};

const capsFromDeepLink = (details: PubkyDeepLinkDetails): string[] => {
	return details.capabilities?.map(capability => `${capability.path}:${capability.permission}`) ?? [];
};

export const hasAuthRelayTransport = (
	details: PubkyDeepLinkDetails,
): details is PubkyDeepLinkDetails & { relay: string } => {
	if (!details.relay) return false;
	if (details.kind === 'parent_grant') {
		return Boolean(
			details.ephemeral_public_key &&
			details.client_id &&
			details.client_public_key &&
			details.capabilities?.length,
		);
	}
	if (details.secret) return true;

	const isGrant = details.kind === 'signin_grant' || details.kind === 'signup_grant';
	return isGrant && details.approval_format === 'signed_approval_v1' && Boolean(details.ephemeral_public_key);
};

const parentGrantPrefix = /^(?:(?:pubkyring:\/\/)?pubkyauth|pubkyring):\/\/parent_grant\/?\?/i;

const normalizePubkyDeepLinkInput = (input: string): string => {
	if (parentGrantPrefix.test(input)) return input.replace(parentGrantPrefix, 'pubkyauth://parent_grant?');
	let normalized = input;

	if (normalized.startsWith('pubkyring://pubkyauth://')) {
		normalized = normalized.replace('pubkyring://', '');
	}

	if (normalized.startsWith('pubkyauth///')) {
		normalized = normalized.replace('pubkyauth///', 'pubkyauth:///');
	}

	if (normalized.startsWith('pubkyring://')) {
		const path = normalized.replace('pubkyring://', '');
		if (
			path.startsWith('signin?') ||
			path.startsWith('signin/?') ||
			path.startsWith('signup?') ||
			path.startsWith('signup/?') ||
			path.startsWith('direct_signup?') ||
			path.startsWith('direct_signup/?')
		) {
			normalized = `pubkyauth://${path}`;
		}
	}

	for (const route of ['signin', 'signup', 'direct_signup', 'signin_grant', 'signup_grant']) {
		normalized = normalized.replace(`pubkyauth://${route}/?`, `pubkyauth://${route}?`);
	}

	return normalized;
};

const parsePubkyDeepLink = async (
	input: string,
	rawInput: string,
	source: InputSource,
): Promise<ParsedInput | null> => {
	const normalizedInput = normalizePubkyDeepLinkInput(input);
	const deepLinkResult = await parseDeepLink(normalizedInput);
	if (deepLinkResult.isErr()) {
		return null;
	}

	const details = deepLinkResult.value;
	const xCallback = xCallbackFromDeepLink(details);

	if (details.kind === 'direct_signup' && details.homeserver) {
		return {
			action: InputAction.DirectSignup,
			data: {
				action: InputAction.DirectSignup,
				params: {
					homeserver: details.homeserver,
					inviteCode: details.signup_token ?? '',
					xCallback,
				},
			},
			source,
			rawInput,
		};
	}

	if ((details.kind === 'signup' || details.kind === 'signup_grant') && details.homeserver) {
		if (hasAuthRelayTransport(details)) {
			return {
				action: InputAction.Signup,
				data: {
					action: InputAction.Signup,
					params: {
						homeserver: details.homeserver,
						inviteCode: details.signup_token ?? '',
						relay: details.relay,
						secret: details.secret,
						caps: capsFromDeepLink(details),
						kind: details.kind,
						...(details.kind === 'signup_grant'
							? {
									clientId: details.client_id,
									clientPublicKey: details.client_public_key,
									approvalFormat: details.approval_format,
									ephemeralPublicKey: details.ephemeral_public_key,
								}
							: {}),
						xCallback,
					},
				},
				source,
				rawInput,
			};
		}

		return {
			action: InputAction.DirectSignup,
			data: {
				action: InputAction.DirectSignup,
				params: {
					homeserver: details.homeserver,
					inviteCode: details.signup_token ?? '',
					xCallback,
				},
			},
			source,
			rawInput,
		};
	}

	if (
		(details.kind === 'signin' || details.kind === 'signin_grant' || details.kind === 'parent_grant') &&
		hasAuthRelayTransport(details)
	) {
		const expected =
			details.kind === 'signin_grant'
				? parseRequestExpectedSigner(rawInput.trim(), normalizedInput)
				: { ok: true as const };
		if (!expected.ok) {
			return null;
		}
		return {
			action: InputAction.Auth,
			data: {
				action: InputAction.Auth,
				params: {
					relay: details.relay,
					secret: details.secret,
					caps: capsFromDeepLink(details),
					kind: details.kind,
					homeserver: details.homeserver,
					signupToken: details.signup_token,
					...(expected.expectedSigner ? { expectedSigner: expected.expectedSigner } : {}),
					xCallback,
				},
				rawUrl: normalizedInput,
			},
			source,
			rawInput,
		};
	}

	if (details.kind === 'secret_export' && details.secret) {
		return {
			action: InputAction.Import,
			data: {
				action: InputAction.Import,
				params: {
					data: details.secret,
					backupPreference: EBackupPreference.encryptedFile,
				},
			},
			source,
			rawInput,
		};
	}

	return null;
};

/**
 * Main parsing function - the single entry point for all input parsing
 *
 * @param rawInput - The raw input string from any source
 * @param source - Where the input came from (deeplink, scan, clipboard)
 * @returns ParsedInput object with action type, data, and metadata
 */
export const parseInput = async (rawInput: string, source: InputSource): Promise<ParsedInput> => {
	if (!rawInput || typeof rawInput !== 'string') {
		return {
			action: InputAction.Unknown,
			data: { action: InputAction.Unknown, params: { rawData: rawInput || '' } },
			source,
			rawInput: rawInput || '',
		};
	}

	let processedInput = rawInput.trim();

	// Snapshot of the original (still-encoded) query string. Used only for
	// x-callback URL extraction so values like `x-cancel=bitkit%3A%2F%2F...`
	// containing inner '?', '=', or '&' are preserved verbatim and decoded
	// exactly once.
	const rawQueryStart = processedInput.indexOf('?');
	const rawEncodedQuery = rawQueryStart !== -1 ? processedInput.substring(rawQueryStart) : '';

	// Try to decode URL encoding - may need multiple passes for double-encoded URLs
	let decoded = processedInput;
	for (let i = 0; i < 3; i++) {
		// Once the envelope is open, leave encoded holder, scope and relay values to the SDK.
		if (parentGrantPrefix.test(decoded)) break;
		try {
			const newDecoded = decodeURIComponent(decoded);
			if (newDecoded === decoded) break; // No more encoding to decode
			decoded = newDecoded;
		} catch {
			break; // Stop if decoding fails
		}
	}
	processedInput = decoded;

	// Check for migrate deeplink format (pubkyring://migrate?index=X&total=Y&key=Z)
	// This must be checked early before other parsing strips the protocol
	// Normalize trailing slash before query string for migrate URL
	if (processedInput.startsWith('pubkyring://migrate/?'))
		processedInput = processedInput.replace('pubkyring://migrate/?', 'pubkyring://migrate?');
	if (processedInput.startsWith('pubkyring://migrate?')) {
		try {
			const queryString = processedInput.substring('pubkyring://migrate?'.length);
			const params = new URLSearchParams(queryString);
			const index = parseInt(params.get('index') || '', 10);
			const total = parseInt(params.get('total') || '', 10);
			const key = decodeURIComponent(params.get('key') || '');

			if (!isNaN(index) && !isNaN(total) && key) {
				return {
					action: InputAction.Migrate,
					data: {
						action: InputAction.Migrate,
						params: {
							index,
							total,
							key,
						},
					},
					source,
					rawInput,
				};
			}
		} catch {
			// Invalid format, continue with other parsing
		}
	}

	const deepLinkParsed = await parsePubkyDeepLink(processedInput, rawInput, source);
	if (deepLinkParsed) {
		return deepLinkParsed;
	}

	// Remove pubkyring:// wrapper protocol for Ring-owned routes.
	if (processedInput.startsWith('pubkyring://')) {
		processedInput = processedInput.replace('pubkyring://', '');
	}

	// Remove protocol prefixes for further analysis
	let urlWithoutProtocol = processedInput;
	if (urlWithoutProtocol.startsWith('pubkyauth://')) {
		urlWithoutProtocol = urlWithoutProtocol.replace('pubkyauth://', '');
	}

	// 1. Check for invite code in URL
	const inviteCode = parseInviteCodeFromUrl(processedInput);
	if (inviteCode) {
		// Extract x-callback params from the original encoded query so inner
		// callback URLs round-trip verbatim.
		const inviteXCallback = extractXCallbackParams(rawEncodedQuery);
		return {
			action: InputAction.Invite,
			data: { action: InputAction.Invite, params: { inviteCode, xCallback: inviteXCallback } },
			source,
			rawInput,
		};
	}

	// 2. Check if it's a standalone invite code (XXXX-XXXX-XXXX format)
	if (isValidInviteCode(urlWithoutProtocol)) {
		return {
			action: InputAction.Invite,
			data: { action: InputAction.Invite, params: { inviteCode: urlWithoutProtocol } },
			source,
			rawInput,
		};
	}

	// 3. Check for import data (recovery phrase or secret key)
	const formatted = formatImportData(processedInput);
	const importValidation = await validateImportData(formatted);
	if (importValidation.isValid) {
		return {
			action: InputAction.Import,
			data: {
				action: InputAction.Import,
				params: {
					data: formatted,
					backupPreference: importValidation.backupPreference,
				},
			},
			source,
			rawInput,
		};
	}

	// 4. Quick check for recovery phrase pattern (12 words) even if validation failed
	// This handles cases where the mnemonic might be valid but validation takes time
	const words = formatted.trim().split(/\s+/);
	if (words.length === 12) {
		// Re-validate more carefully
		const mnemonicRes = await mnemonicPhraseToKeypair(formatted.toLowerCase());
		if (mnemonicRes.isOk()) {
			return {
				action: InputAction.Import,
				data: {
					action: InputAction.Import,
					params: {
						data: formatted.toLowerCase(),
						backupPreference: EBackupPreference.recoveryPhrase,
					},
				},
				source,
				rawInput,
			};
		}
	}

	// 5. Default to unknown
	return {
		action: InputAction.Unknown,
		data: { action: InputAction.Unknown, params: { rawData: processedInput } },
		source,
		rawInput,
	};
};

/**
 * Type guards for action data
 */
export const isAuthAction = (
	data: ActionData,
): data is { action: InputAction.Auth; params: AuthParams; rawUrl: string } => {
	return data.action === InputAction.Auth;
};

export const isImportAction = (
	data: ActionData,
): data is { action: InputAction.Import; params: ImportParams } => {
	return data.action === InputAction.Import;
};

export const isMigrateAction = (
	data: ActionData,
): data is { action: InputAction.Migrate; params: MigrateParams } => {
	return data.action === InputAction.Migrate;
};

export const isSignupAction = (
	data: ActionData,
): data is { action: InputAction.Signup; params: SignupParams } => {
	return data.action === InputAction.Signup;
};

export const isDirectSignupAction = (
	data: ActionData,
): data is { action: InputAction.DirectSignup; params: DirectSignupParams } => {
	return data.action === InputAction.DirectSignup;
};

export const isInviteAction = (
	data: ActionData,
): data is { action: InputAction.Invite; params: InviteParams } => {
	return data.action === InputAction.Invite;
};

export const isUnknownAction = (
	data: ActionData,
): data is { action: InputAction.Unknown; params: { rawData: string } } => {
	return data.action === InputAction.Unknown;
};
