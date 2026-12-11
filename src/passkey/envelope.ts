/**
 * Pubky WebAuthn envelope ("E").
 *
 * The web app puts E in the WebAuthn challenge (Android) or in the iOS PRF
 * mailbox. Layout, all integers big-endian:
 *
 *   magic "PKYWA1" (6) | version u8 | flags u8 | exp u32 (unix s) |
 *   nonce (16) | urlLen u16 | pubkyauth:// URL (UTF-8, urlLen bytes)
 *
 * Keep in sync with the Swift (ios/PubkyRingCredentialProvider) and web
 * (pubky-app src/libs/passkey) implementations. Shared vectors live in
 * __tests__/fixtures/passkey/vectors.json.
 */

import { Buffer } from 'buffer';

export const ENVELOPE_MAGIC = 'PKYWA1';
export const ENVELOPE_MAGIC_BASE64_PREFIX = 'UEtZV0Ex';
export const ENVELOPE_VERSION = 1;
export const ENVELOPE_NONCE_LENGTH = 16;
export const ENVELOPE_HEADER_LENGTH = 6 + 1 + 1 + 4 + ENVELOPE_NONCE_LENGTH + 2;
export const ENVELOPE_MAX_URL_LENGTH = 4096;
export const ENVELOPE_MIN_BASE64_LENGTH = 40;
export const ENVELOPE_MAX_BASE64_LENGTH = 5504;

export interface PubkyEnvelope {
	version: number;
	flags: number;
	exp: number;
	nonce: Uint8Array;
	url: string;
}

const MAGIC_BYTES = new Uint8Array([...ENVELOPE_MAGIC].map(char => char.charCodeAt(0)));

const utf8Encode = (value: string): Uint8Array => new Uint8Array(Buffer.from(value, 'utf8'));

/** Strict RFC 3629 UTF-8 byte validator (matches Swift's String(data:encoding:.utf8)). */
const isValidUtf8 = (bytes: Uint8Array): boolean => {
	let i = 0;
	while (i < bytes.length) {
		const b0 = bytes[i];
		if (b0 <= 0x7f) {
			i += 1;
		} else if (b0 >= 0xc2 && b0 <= 0xdf) {
			if (i + 1 >= bytes.length) return false;
			const b1 = bytes[i + 1];
			if (b1 < 0x80 || b1 > 0xbf) return false;
			i += 2;
		} else if (b0 === 0xe0) {
			if (i + 2 >= bytes.length) return false;
			const b1 = bytes[i + 1];
			const b2 = bytes[i + 2];
			if (b1 < 0xa0 || b1 > 0xbf || b2 < 0x80 || b2 > 0xbf) return false;
			i += 3;
		} else if ((b0 >= 0xe1 && b0 <= 0xec) || (b0 >= 0xee && b0 <= 0xef)) {
			if (i + 2 >= bytes.length) return false;
			const b1 = bytes[i + 1];
			const b2 = bytes[i + 2];
			if (b1 < 0x80 || b1 > 0xbf || b2 < 0x80 || b2 > 0xbf) return false;
			i += 3;
		} else if (b0 === 0xed) {
			if (i + 2 >= bytes.length) return false;
			const b1 = bytes[i + 1];
			const b2 = bytes[i + 2];
			if (b1 < 0x80 || b1 > 0x9f || b2 < 0x80 || b2 > 0xbf) return false;
			i += 3;
		} else if (b0 === 0xf0) {
			if (i + 3 >= bytes.length) return false;
			const b1 = bytes[i + 1];
			const b2 = bytes[i + 2];
			const b3 = bytes[i + 3];
			if (b1 < 0x90 || b1 > 0xbf || b2 < 0x80 || b2 > 0xbf || b3 < 0x80 || b3 > 0xbf) return false;
			i += 4;
		} else if (b0 >= 0xf1 && b0 <= 0xf3) {
			if (i + 3 >= bytes.length) return false;
			const b1 = bytes[i + 1];
			const b2 = bytes[i + 2];
			const b3 = bytes[i + 3];
			if (b1 < 0x80 || b1 > 0xbf || b2 < 0x80 || b2 > 0xbf || b3 < 0x80 || b3 > 0xbf) return false;
			i += 4;
		} else if (b0 === 0xf4) {
			if (i + 3 >= bytes.length) return false;
			const b1 = bytes[i + 1];
			const b2 = bytes[i + 2];
			const b3 = bytes[i + 3];
			if (b1 < 0x80 || b1 > 0x8f || b2 < 0x80 || b2 > 0xbf || b3 < 0x80 || b3 > 0xbf) return false;
			i += 4;
		} else {
			return false;
		}
	}
	return true;
};

const utf8Decode = (bytes: Uint8Array): string => {
	if (!isValidUtf8(bytes)) {
		throw new Error('Envelope URL is not valid UTF-8');
	}
	return Buffer.from(bytes).toString('utf8');
};

export const hasEnvelopeMagic = (bytes: Uint8Array): boolean =>
	bytes.length >= MAGIC_BYTES.length && MAGIC_BYTES.every((byte, i) => bytes[i] === byte);

/** Cheaply checks magic and length bounds on a base64url envelope string before decoding. */
export const hasEnvelopeBase64Prefix = (value: string): boolean =>
	value.length >= ENVELOPE_MIN_BASE64_LENGTH &&
	value.length <= ENVELOPE_MAX_BASE64_LENGTH &&
	value.startsWith(ENVELOPE_MAGIC_BASE64_PREFIX);

export const encodeEnvelope = ({ version = ENVELOPE_VERSION, flags = 0, exp, nonce, url }: Omit<PubkyEnvelope, 'version' | 'flags'> & Partial<Pick<PubkyEnvelope, 'version' | 'flags'>>): Uint8Array => {
	if (nonce.length !== ENVELOPE_NONCE_LENGTH) {
		throw new Error('Envelope nonce must be 16 bytes');
	}
	const urlBytes = utf8Encode(url);
	if (urlBytes.length > ENVELOPE_MAX_URL_LENGTH) {
		throw new Error('Envelope URL is too long');
	}
	const out = new Uint8Array(ENVELOPE_HEADER_LENGTH + urlBytes.length);
	const view = new DataView(out.buffer);
	out.set(MAGIC_BYTES, 0);
	out[6] = version;
	out[7] = flags;
	view.setUint32(8, exp);
	out.set(nonce, 12);
	view.setUint16(12 + ENVELOPE_NONCE_LENGTH, urlBytes.length);
	out.set(urlBytes, ENVELOPE_HEADER_LENGTH);
	return out;
};

export const decodeEnvelope = (bytes: Uint8Array): PubkyEnvelope => {
	if (!hasEnvelopeMagic(bytes)) {
		throw new Error('Not a Pubky envelope');
	}
	if (bytes.length < ENVELOPE_HEADER_LENGTH) {
		throw new Error('Envelope is truncated');
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const version = bytes[6];
	if (version !== ENVELOPE_VERSION) {
		throw new Error(`Unsupported envelope version ${version}`);
	}
	const urlLength = view.getUint16(12 + ENVELOPE_NONCE_LENGTH);
	if (urlLength > ENVELOPE_MAX_URL_LENGTH || bytes.length !== ENVELOPE_HEADER_LENGTH + urlLength) {
		throw new Error('Envelope length mismatch');
	}
	return {
		version,
		flags: bytes[7],
		exp: view.getUint32(8),
		nonce: bytes.slice(12, 12 + ENVELOPE_NONCE_LENGTH),
		url: utf8Decode(bytes.subarray(ENVELOPE_HEADER_LENGTH)),
	};
};

export const base64UrlEncode = (bytes: Uint8Array): string =>
	Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/[=]+$/, '');

export const base64UrlDecode = (value: string): Uint8Array => {
	const clean = value.replace(/\+/g, '-').replace(/\//g, '_').replace(/[=]+$/, '');
	if (!/^[A-Za-z0-9_-]*$/.test(clean) || clean.length % 4 === 1) {
		throw new Error('Invalid base64url');
	}
	return new Uint8Array(Buffer.from(clean.replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
};
