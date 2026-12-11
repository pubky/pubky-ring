/**
 * Node reference implementation of the Pubky WebAuthn envelope and the iOS
 * PRF request mailbox (PLAN.md sections 5.3 and 6.2). It exists only to
 * produce and check the shared vectors in
 * __tests__/fixtures/passkey/vectors.json, which the Swift extension and the
 * pubky-app web implementation are tested against.
 */
const { Buffer } = require('buffer');
const crypto = require('crypto');

const MAILBOX_DOMAIN = 'pubky-ring-webauthn-mailbox-v1';
const REPORT_DOMAIN = 'pubky-ring-webauthn-report-v1';
const REPORT_VERSION = 2;
const REPORT_HPKE_INFO = Buffer.from(`${REPORT_DOMAIN}/hpke`, 'utf8');
const REPORT_AAD_PREFIX = Buffer.from(`${REPORT_DOMAIN}/aad`, 'utf8');
const HINT_DOMAIN = 'pubky-ring-passkey-hint-v1';
const HINT_VERSION = 1;
const HINT_KEY_INFO = Buffer.from(`${HINT_DOMAIN}/key`, 'utf8');
const HINT_AAD = Buffer.from(`${HINT_DOMAIN}/aad`, 'utf8');
const HINT_BODY_LENGTH = 1 + 12 + 2 + 16;

// RFC 8410 DER prefixes for raw 32-byte X25519 keys.
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
// RFC 9180 HPKE Base mode: DHKEM(X25519, HKDF-SHA256) (0x0020), HKDF-SHA256 (0x0001), AES-256-GCM (0x0002).
const HPKE_KEM_SUITE = Buffer.concat([Buffer.from('KEM', 'ascii'), Buffer.from([0x00, 0x20])]);
const HPKE_SUITE = Buffer.concat([
	Buffer.from('HPKE', 'ascii'),
	Buffer.from([0x00, 0x20, 0x00, 0x01, 0x00, 0x02]),
]);

const hmacSha256 = (key, data) =>
	crypto.createHmac('sha256', key.length ? key : Buffer.alloc(32)).update(data).digest();

const i2osp = (value, width) => {
	const out = Buffer.alloc(width);
	out.writeUIntBE(value, 0, width);
	return out;
};

const hpkeLabeledExtract = (suiteId, salt, label, ikm) =>
	hmacSha256(
		salt,
		Buffer.concat([Buffer.from('HPKE-v1', 'ascii'), suiteId, Buffer.from(label, 'ascii'), ikm]),
	);

const hpkeLabeledExpand = (suiteId, prk, label, info, length) => {
	const labeledInfo = Buffer.concat([
		i2osp(length, 2),
		Buffer.from('HPKE-v1', 'ascii'),
		suiteId,
		Buffer.from(label, 'ascii'),
		info,
	]);
	let out = Buffer.alloc(0);
	let t = Buffer.alloc(0);
	let counter = 1;
	while (out.length < length) {
		t = hmacSha256(prk, Buffer.concat([t, labeledInfo, Buffer.from([counter++])]));
		out = Buffer.concat([out, t]);
	}
	return out.subarray(0, length);
};

const x25519PrivateKeyFromRaw = raw =>
	crypto.createPrivateKey({ key: Buffer.concat([X25519_PKCS8_PREFIX, raw]), format: 'der', type: 'pkcs8' });

const x25519PublicKeyFromRaw = raw =>
	crypto.createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, raw]), format: 'der', type: 'spki' });

const x25519PublicKeyFromPrivate = skRaw =>
	crypto.createPublicKey(x25519PrivateKeyFromRaw(skRaw)).export({ format: 'der', type: 'spki' }).subarray(-32);

const hpkeKeySchedule = (sharedSecret, info) => {
	const pskIdHash = hpkeLabeledExtract(HPKE_SUITE, Buffer.alloc(0), 'psk_id_hash', Buffer.alloc(0));
	const infoHash = hpkeLabeledExtract(HPKE_SUITE, Buffer.alloc(0), 'info_hash', info);
	const context = Buffer.concat([Buffer.from([0x00]), pskIdHash, infoHash]);
	const secret = hpkeLabeledExtract(HPKE_SUITE, sharedSecret, 'secret', Buffer.alloc(0));
	const key = hpkeLabeledExpand(HPKE_SUITE, secret, 'key', context, 32);
	const baseNonce = hpkeLabeledExpand(HPKE_SUITE, secret, 'base_nonce', context, 12);
	return { key, baseNonce };
};

const dhkemSharedSecret = (dh, enc, pkR) => {
	if (dh.length !== 32 || dh.every(b => b === 0)) throw new Error('Invalid X25519 shared secret');
	const kemContext = Buffer.concat([enc, pkR]);
	const eaePrk = hpkeLabeledExtract(HPKE_KEM_SUITE, Buffer.alloc(0), 'eae_prk', dh);
	return hpkeLabeledExpand(HPKE_KEM_SUITE, eaePrk, 'shared_secret', kemContext, 32);
};

const encodeEnvelope = ({ version = 1, flags = 0, exp, nonce, url }) => {
	const urlBytes = Buffer.from(url, 'utf8');
	const header = Buffer.alloc(30);
	header.write('PKYWA1', 0, 'ascii');
	header[6] = version;
	header[7] = flags;
	header.writeUInt32BE(exp, 8);
	Buffer.from(nonce).copy(header, 12);
	header.writeUInt16BE(urlBytes.length, 28);
	return Buffer.concat([header, urlBytes]);
};

const sha256 = (...parts) => crypto.createHash('sha256').update(Buffer.concat(parts.map(part => Buffer.from(part)))).digest();

/** WebAuthn PRF salt hashing: what an authenticator receives for prf.eval.first = r. */
const prfSalt = r => sha256(Buffer.from('WebAuthn PRF', 'utf8'), Buffer.from([0]), r);

const mailboxKey = s => Buffer.from(crypto.hkdfSync('sha256', s, Buffer.alloc(0), Buffer.from(`${MAILBOX_DOMAIN}/key`, 'utf8'), 32));

const mailboxChannel = s => sha256(Buffer.from(`${MAILBOX_DOMAIN}/channel`, 'utf8'), s).toString('base64url');

const sealMailbox = ({ s, gcmNonce, envelope, rpId }) => {
	const cipher = crypto.createCipheriv('aes-256-gcm', mailboxKey(s), gcmNonce);
	cipher.setAAD(Buffer.from(rpId, 'utf8'));
	const ciphertext = Buffer.concat([cipher.update(envelope), cipher.final()]);
	return Buffer.concat([gcmNonce, ciphertext, cipher.getAuthTag()]);
};

const openMailbox = ({ s, body, rpId }) => {
	const decipher = crypto.createDecipheriv('aes-256-gcm', mailboxKey(s), body.subarray(0, 12));
	decipher.setAAD(Buffer.from(rpId, 'utf8'));
	decipher.setAuthTag(body.subarray(body.length - 16));
	return Buffer.concat([decipher.update(body.subarray(12, body.length - 16)), decipher.final()]);
};

/** Ring credential ID for (rpId, pubky): 16 bytes, stable across reinstalls of the snapshot. */
const credentialId = (rpId, pubky) => sha256(Buffer.from('pubky-ring-credential-v1', 'utf8'), Buffer.from([0]), Buffer.from(rpId, 'utf8'), Buffer.from([0]), Buffer.from(pubky, 'utf8')).subarray(0, 16);

/** Where Ring tells the page why it refused a request: the request's relay, keyed by the envelope nonce. */
const reportChannel = nonce => sha256(Buffer.from(`${REPORT_DOMAIN}/channel`, 'utf8'), nonce).toString('base64url');

const reportUrl = (relay, nonce) => `${relay.replace(/\/+$/, '')}/${reportChannel(nonce)}`;

const reportAad = (nonce, rpId) =>
	Buffer.concat([REPORT_AAD_PREFIX, Buffer.from([0]), Buffer.from(nonce), Buffer.from([0]), Buffer.from(rpId, 'utf8')]);

const reportPlaintext = (reason, nonce) =>
	JSON.stringify({ v: REPORT_VERSION, reason, nonce: Buffer.from(nonce).toString('base64url') });

/**
 * Seals a refusal report to the request's X25519 `epk` using RFC 9180 HPKE Base mode
 * (DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, AES-256-GCM).
 * Wire format: 0x02 (1 byte version) || enc (32 bytes) || ciphertext || tag (16 bytes).
 */
const sealReport = ({ epk, nonce, rpId, reason, ephemeralSecret = crypto.randomBytes(32) }) => {
	const pkR = Buffer.isBuffer(epk) ? epk : Buffer.from(epk, 'base64url');
	if (pkR.length !== 32) throw new Error('Invalid epk length');
	const skE = Buffer.from(ephemeralSecret);
	if (skE.length !== 32) throw new Error('Invalid ephemeral secret length');
	const enc = x25519PublicKeyFromPrivate(skE);
	const dh = crypto.diffieHellman({
		privateKey: x25519PrivateKeyFromRaw(skE),
		publicKey: x25519PublicKeyFromRaw(pkR),
	});
	const sharedSecret = dhkemSharedSecret(dh, enc, pkR);
	const { key, baseNonce } = hpkeKeySchedule(sharedSecret, REPORT_HPKE_INFO);
	const cipher = crypto.createCipheriv('aes-256-gcm', key, baseNonce);
	cipher.setAAD(reportAad(nonce, rpId));
	const pt = Buffer.from(reportPlaintext(reason, nonce), 'utf8');
	const ct = Buffer.concat([cipher.update(pt), cipher.final(), cipher.getAuthTag()]);
	return Buffer.concat([Buffer.from([REPORT_VERSION]), enc, ct]);
};

const openReport = ({ recipientSecret, nonce, rpId, body }) => {
	const buf = Buffer.from(body);
	if (buf.length <= 1 + 32 + 16 || buf[0] !== REPORT_VERSION) throw new Error('Invalid report framing');
	const skR = Buffer.from(recipientSecret);
	if (skR.length !== 32) throw new Error('Invalid recipient secret length');
	const pkR = x25519PublicKeyFromPrivate(skR);
	const enc = buf.subarray(1, 33);
	const ct = buf.subarray(33, buf.length - 16);
	const tag = buf.subarray(buf.length - 16);
	const dh = crypto.diffieHellman({
		privateKey: x25519PrivateKeyFromRaw(skR),
		publicKey: x25519PublicKeyFromRaw(enc),
	});
	const sharedSecret = dhkemSharedSecret(dh, enc, pkR);
	const { key, baseNonce } = hpkeKeySchedule(sharedSecret, REPORT_HPKE_INFO);
	const decipher = crypto.createDecipheriv('aes-256-gcm', key, baseNonce);
	decipher.setAAD(reportAad(nonce, rpId));
	decipher.setAuthTag(tag);
	const pt = Buffer.concat([decipher.update(ct), decipher.final()]);
	const parsed = JSON.parse(pt.toString('utf8'));
	if (parsed.v !== REPORT_VERSION || typeof parsed.reason !== 'string' || parsed.nonce !== Buffer.from(nonce).toString('base64url')) {
		throw new Error('Invalid report payload');
	}
	return parsed;
};

/**
 * Domain-separated passkey-ready hint channel and AES-256-GCM sealing derived from the
 * 32-byte pubkyauth relay secret (docs/passkey-ready-hint.md).
 * Wire format: 0x01 (1 byte version) || nonce (12 bytes) || ciphertext (2 bytes) || tag (16 bytes) = 31 bytes.
 */
const hintChannel = secret => {
	const raw = Buffer.isBuffer(secret) ? secret : Buffer.from(secret);
	if (raw.length !== 32) throw new Error('Invalid secret length');
	return sha256(Buffer.from(`${HINT_DOMAIN}/channel`, 'utf8'), raw).toString('base64url');
};

const hintUrl = (relay, secret) => `${relay.replace(/\/+$/, '')}/${hintChannel(secret)}`;

const hintKey = secret => {
	const raw = Buffer.isBuffer(secret) ? secret : Buffer.from(secret);
	if (raw.length !== 32) throw new Error('Invalid secret length');
	return Buffer.from(crypto.hkdfSync('sha256', raw, Buffer.alloc(0), HINT_KEY_INFO, 32));
};

const hintPlaintext = passkeyReady => Buffer.from([HINT_VERSION, passkeyReady ? 0x01 : 0x00]);

const sealHint = ({ secret, passkeyReady, gcmNonce = crypto.randomBytes(12) }) => {
	if (typeof passkeyReady !== 'boolean') throw new Error('passkeyReady must be boolean');
	const raw = Buffer.isBuffer(secret) ? secret : Buffer.from(secret);
	if (raw.length !== 32) throw new Error('Invalid secret length');
	const nonce = Buffer.from(gcmNonce);
	if (nonce.length !== 12) throw new Error('Invalid GCM nonce length');
	const cipher = crypto.createCipheriv('aes-256-gcm', hintKey(raw), nonce);
	cipher.setAAD(HINT_AAD);
	const ct = Buffer.concat([cipher.update(hintPlaintext(passkeyReady)), cipher.final()]);
	const body = Buffer.concat([Buffer.from([HINT_VERSION]), nonce, ct, cipher.getAuthTag()]);
	if (body.length !== HINT_BODY_LENGTH) throw new Error('Unexpected hint body length');
	return body;
};

const openHint = ({ secret, body }) => {
	const raw = Buffer.isBuffer(secret) ? secret : Buffer.from(secret);
	if (raw.length !== 32) throw new Error('Invalid secret length');
	const buf = Buffer.from(body);
	if (buf.length !== HINT_BODY_LENGTH || buf[0] !== HINT_VERSION) {
		throw new Error('Invalid hint framing');
	}
	const nonce = buf.subarray(1, 13);
	const ct = buf.subarray(13, 15);
	const tag = buf.subarray(15, 31);
	const decipher = crypto.createDecipheriv('aes-256-gcm', hintKey(raw), nonce);
	decipher.setAAD(HINT_AAD);
	decipher.setAuthTag(tag);
	const pt = Buffer.concat([decipher.update(ct), decipher.final()]);
	if (pt.length !== 2 || pt[0] !== HINT_VERSION || (pt[1] !== 0x00 && pt[1] !== 0x01)) {
		throw new Error('Invalid hint payload');
	}
	return pt[1] === 0x01;
};

module.exports = {
	MAILBOX_DOMAIN,
	REPORT_DOMAIN,
	REPORT_VERSION,
	REPORT_HPKE_INFO,
	REPORT_AAD_PREFIX,
	HINT_DOMAIN,
	HINT_VERSION,
	HINT_KEY_INFO,
	HINT_AAD,
	HINT_BODY_LENGTH,
	encodeEnvelope,
	prfSalt,
	mailboxKey,
	mailboxChannel,
	sealMailbox,
	openMailbox,
	credentialId,
	x25519PublicKeyFromPrivate,
	reportChannel,
	reportUrl,
	reportAad,
	reportPlaintext,
	sealReport,
	openReport,
	hintChannel,
	hintUrl,
	hintKey,
	hintPlaintext,
	sealHint,
	openHint,
};
