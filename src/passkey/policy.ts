import { decodeEnvelope, PubkyEnvelope } from './envelope';
import { PASSKEY_KNOWN_RP_IDS } from './config';

/**
 * How a request's client ID (`cid`) must relate to the WebAuthn rpId that the
 * OS verified. James chose 'exact' (PLAN.md section 14, decision 4). Switch to
 * 'subdomain' to also accept, for example, cid `staging.pubky.app` at rpId
 * `pubky.app`. The Swift twin lives in ios/PubkyRingCredentialProvider/PasskeyPolicy.swift.
 */
export type ClientIdPolicy = 'exact' | 'subdomain';
export const CLIENT_ID_POLICY: ClientIdPolicy = 'exact';

export const ENVELOPE_MAX_LIFETIME_SECONDS = 300;
export const ENVELOPE_CLOCK_SKEW_SECONDS = 30;

export const isEnvelopeExpired = (exp: number, nowSeconds: number): boolean =>
	exp + ENVELOPE_CLOCK_SKEW_SECONDS < nowSeconds;

const hasControlOrSpace = (value: string): boolean => {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code <= 0x20 || code === 0x7f) return true;
	}
	return false;
};

const hasControlSpaceOrNonAscii = (value: string): boolean => {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x20 || code >= 0x7f) return true;
	}
	return false;
};

const DNS_HOST = /^[a-z0-9.-]+$/;
const NUMERIC_LABEL = /^(?:[0-9]+|0x[0-9a-f]+)$/;

const normaliseHost = (host: string): string => {
	if (hasControlOrSpace(host) || /\s/.test(host)) return '';
	return host.toLowerCase().replace(/\.$/, '');
};

export const isHostAllowed = (host: string, rpId: string, policy: ClientIdPolicy = CLIENT_ID_POLICY): boolean => {
	const candidate = normaliseHost(host);
	const expected = normaliseHost(rpId);
	if (!candidate || !expected) return false;
	if (candidate === expected) return true;
	return policy === 'subdomain' && candidate.endsWith(`.${expected}`);
};

export const isClientIdAllowed = ({
	clientId,
	rpId,
	policy = CLIENT_ID_POLICY,
}: {
	clientId: string;
	rpId: string;
	policy?: ClientIdPolicy;
}): boolean => isHostAllowed(clientId, rpId, policy);

/**
 * Returns true only when `rpId` normalises to one of Ring's trusted known rpIds
 * (`PASSKEY_KNOWN_RP_IDS` by default). Mirrors `PasskeySitePreference.isKnownRpId` in Swift.
 */
export const isKnownPasskeyRpId = (
	rpId: string,
	knownRpIds: readonly string[] = PASSKEY_KNOWN_RP_IDS,
): boolean => {
	const normalised = normaliseHost(rpId);
	if (!normalised || normalised.length > 253) return false;
	for (const candidate of knownRpIds) {
		const normalisedCandidate = normaliseHost(candidate);
		if (normalisedCandidate && normalisedCandidate === normalised) return true;
	}
	return false;
};

export interface PubkyAuthLinkFields {
	route: string;
	capabilities?: string;
	clientId?: string;
	relay?: string;
	approvalFormat?: string;
	ephemeralPublicKey?: string;
	clientPublicKey?: string;
	hasSecret: boolean;
	expectedSigner?: string;
	/** An app's request for Paykit access, which only Ring itself can review. */
	dispatchRequest?: string;
}

const STRICT_PERCENT_RE = /^(?:[^%]|%[0-9A-Fa-f]{2})*$/;
// Canonical 52-char z-base-32 public key (same pattern as src/utils/expectedSigner.ts).
const Z32_PUBLIC_KEY_RE = /^[ybndrfg8ejkmcpqxot1uwisza345h769]{51}[yo]$/;

export const isValidExpectedSigner = (value: string): boolean => Z32_PUBLIC_KEY_RE.test(value);

const decodeFormComponent = (raw: string): string | null => {
	if (!STRICT_PERCENT_RE.test(raw)) return null;
	try {
		return decodeURIComponent(raw.replace(/\+/g, ' '));
	} catch {
		return null;
	}
};

/**
 * Rejects non-https relays, queries/fragments, userinfo, host-less authorities (e.g. https://:443),
 * invalid ports, localhost, and IP-literal hosts (IPv4 dotted-quad, numeric/hex/octal shorthands,
 * and IPv6 literals). Shared by consent-time policy and refusal-report dispatch.
 */
export const isAllowedRelayUrl = (relay: string): boolean => {
	if (!relay || relay.includes('?') || relay.includes('#') || hasControlSpaceOrNonAscii(relay)) {
		return false;
	}
	const schemeIdx = relay.indexOf('://');
	if (schemeIdx === -1 || relay.slice(0, schemeIdx).toLowerCase() !== 'https') {
		return false;
	}
	const afterScheme = relay.slice(schemeIdx + 3);
	const slashIdx = afterScheme.indexOf('/');
	const authority = slashIdx === -1 ? afterScheme : afterScheme.slice(0, slashIdx);
	if (!authority || authority.includes('@')) {
		return false;
	}
	if (authority.includes('[') || authority.includes(']') || (authority.match(/:/g)?.length ?? 0) > 1) {
		return false;
	}
	const colonIdx = authority.indexOf(':');
	// Check the raw host (before JS URL normalises IPv4 numeric/octal/hex shorthands).
	const rawHost = (colonIdx === -1 ? authority : authority.slice(0, colonIdx)).toLowerCase();
	if (colonIdx !== -1) {
		const rawPort = authority.slice(colonIdx + 1);
		if (!/^[0-9]+$/.test(rawPort)) return false;
		const port = Number(rawPort);
		if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
	}
	let parsed: URL;
	try {
		parsed = new URL(relay);
	} catch {
		return false;
	}
	if (
		parsed.protocol !== 'https:' ||
		parsed.username !== '' ||
		parsed.password !== '' ||
		parsed.search !== '' ||
		parsed.hash !== ''
	) {
		return false;
	}
	const checkHost = (candidate: string): boolean => {
		const host = candidate.toLowerCase();
		if (!host || host.includes(':') || host.includes('[') || host.includes(']') || !DNS_HOST.test(host)) {
			return false;
		}
		if (host.startsWith('.') || host.startsWith('-') || host.endsWith('-')) return false;
		const trimmed = host.endsWith('.') ? host.slice(0, -1) : host;
		if (!trimmed || trimmed.endsWith('.') || trimmed.includes('..')) return false;
		if (trimmed === 'localhost' || trimmed.endsWith('.localhost')) return false;
		const labels = trimmed.split('.');
		const last = labels[labels.length - 1];
		if (!last || NUMERIC_LABEL.test(last) || labels.every(label => NUMERIC_LABEL.test(label))) {
			return false;
		}
		return true;
	};
	return checkHost(rawHost) && checkHost(parsed.hostname);
};

export const canonicaliseRelay = (relay: string): string | null => {
	if (!isAllowedRelayUrl(relay)) return null;
	const afterScheme = relay.slice('https://'.length);
	const splitIndex = afterScheme.search(/[/?#]/);
	const authorityEnd = splitIndex === -1 ? afterScheme.length : splitIndex;
	const authority = afterScheme.slice(0, authorityEnd).toLowerCase().replace(/:443$/, '');
	if (!authority) return null;
	const rawRest = splitIndex === -1 ? '' : afterScheme.slice(splitIndex);
	const rest = rawRest.startsWith('/') ? rawRest : `/${rawRest}`;
	return `https://${authority}${rest}`;
};

export const parsePubkyAuthQuery = (
	url: string,
): { route: string; params: Map<string, string> } | null => {
	if (hasControlOrSpace(url) || url.includes('#')) return null;
	const match = /^pubkyauth:\/\/([a-z_]*)\/?\?(.*)$/.exec(url);
	if (!match) return null;
	const params = new Map<string, string>();
	const seenKeys = new Set<string>();
	for (const pair of match[2].split('&')) {
		if (!pair) continue;
		const separator = pair.indexOf('=');
		const rawKey = separator === -1 ? pair : pair.slice(0, separator);
		const rawValue = separator === -1 ? '' : pair.slice(separator + 1);
		const key = decodeFormComponent(rawKey);
		const value = decodeFormComponent(rawValue);
		if (key === null || value === null || key.length === 0) return null;
		const canonicalKey = key.toLowerCase();
		if (seenKeys.has(canonicalKey)) return null;
		seenKeys.add(canonicalKey);
		params.set(key, value);
	}
	return { route: match[1], params };
};

export const parsePubkyAuthLink = (url: string): PubkyAuthLinkFields | null => {
	const parsed = parsePubkyAuthQuery(url);
	if (!parsed) return null;
	const { route, params } = parsed;
	return {
		route,
		capabilities: params.get('caps'),
		clientId: params.get('cid'),
		relay: params.get('relay'),
		approvalFormat: params.get('af'),
		ephemeralPublicKey: params.get('epk'),
		clientPublicKey: params.get('cpk'),
		hasSecret: params.has('secret'),
		expectedSigner: params.get('spk'),
		dispatchRequest: params.get('x-pubky-dispatch-request'),
	};
};

export type PasskeyRejectReason =
	| 'malformed'
	| 'expired'
	| 'lifetime'
	| 'replayed'
	| 'unsupported_link'
	| 'insecure_relay'
	| 'client_id_mismatch'
	| 'origin_mismatch';

export type PasskeyValidation =
	| { ok: true; envelope: PubkyEnvelope; link: PubkyAuthLinkFields }
	| { ok: false; reason: PasskeyRejectReason };

export interface ValidatePasskeyRequestInput {
	envelopeBytes: Uint8Array;
	rpId: string;
	/** Host of the browser-verified origin (Android). iOS passes undefined: the OS has already bound the rpId. */
	originHost?: string;
	nowSeconds: number;
	hasSeenNonce?: (nonce: Uint8Array) => boolean;
	policy?: ClientIdPolicy;
}

export const validatePasskeyRequest = ({
	envelopeBytes,
	rpId,
	originHost,
	nowSeconds,
	hasSeenNonce,
	policy = CLIENT_ID_POLICY,
}: ValidatePasskeyRequestInput): PasskeyValidation => {
	let envelope: PubkyEnvelope;
	try {
		envelope = decodeEnvelope(envelopeBytes);
	} catch {
		return { ok: false, reason: 'malformed' };
	}
	if (isEnvelopeExpired(envelope.exp, nowSeconds)) {
		return { ok: false, reason: 'expired' };
	}
	if (envelope.exp > nowSeconds + ENVELOPE_MAX_LIFETIME_SECONDS + ENVELOPE_CLOCK_SKEW_SECONDS) {
		return { ok: false, reason: 'lifetime' };
	}
	if (hasSeenNonce?.(envelope.nonce)) {
		return { ok: false, reason: 'replayed' };
	}
	const link = parsePubkyAuthLink(envelope.url);
	if (!link) {
		return { ok: false, reason: 'malformed' };
	}
	if (link.expectedSigner !== undefined && !isValidExpectedSigner(link.expectedSigner)) {
		return { ok: false, reason: 'malformed' };
	}
	if (
		link.route !== 'signin_grant' ||
		link.capabilities === undefined ||
		link.approvalFormat !== 'v1' ||
		!link.ephemeralPublicKey ||
		!link.clientPublicKey ||
		link.hasSecret ||
		link.dispatchRequest !== undefined
	) {
		return { ok: false, reason: 'unsupported_link' };
	}
	if (!link.relay || !isAllowedRelayUrl(link.relay)) {
		return { ok: false, reason: 'insecure_relay' };
	}
	if (!link.clientId || !isClientIdAllowed({ clientId: link.clientId, rpId, policy })) {
		return { ok: false, reason: 'client_id_mismatch' };
	}
	if (originHost !== undefined && !isHostAllowed(originHost, rpId, policy)) {
		return { ok: false, reason: 'origin_mismatch' };
	}
	return { ok: true, envelope, link };
};
