#!/usr/bin/env node
/**
 * Regenerates __tests__/fixtures/passkey/vectors.json.
 * Usage: node scripts/passkey/generate-vectors.js
 */
const { Buffer } = require('buffer');
const fs = require('fs');
const path = require('path');
const ref = require('./protocol-reference');

const hex = bytes => Buffer.from(bytes).toString('hex');
const fill = (length, start) => Buffer.from(Array.from({ length }, (_, i) => (start + i) % 256));

const RP_ID = 'pubky-ring-demo.vercel.app';
const PUBKY = 'o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo';
const CPK = 'qdw49yskax4cd33s85ojn45qom1hb7unn77d1eou3shnnjd95phy';
const EPK = 'kN-sSW2BOQClhwV8qF4DVOq9xrQHJvhvF-zU_W-KbTQ';
const RELAY = 'https://httprelay.staging.pubky.app/inbox';
const RELAY_ENC = encodeURIComponent(RELAY);
const CAPS = '/pub/pubky.app/:rw';
const CAPS_ENC = encodeURIComponent(CAPS);
const URL =
	`pubkyauth://signin_grant?caps=${CAPS_ENC}&relay=${RELAY_ENC}` +
	`&cid=${RP_ID}&cpk=${CPK}&af=v1&epk=${EPK}`;

const baseParsed = (overrides = {}) => ({
	route: 'signin_grant',
	capabilities: CAPS,
	clientId: RP_ID,
	relay: RELAY,
	approvalFormat: 'v1',
	ephemeralPublicKey: EPK,
	clientPublicKey: CPK,
	hasSecret: false,
	expectedSigner: null,
	...overrides,
});

const buildUrl = (pairs, { prefix = 'pubkyauth://signin_grant?' } = {}) => `${prefix}${pairs.join('&')}`;
const basePairs = (overrides = {}) => {
	const entries = [
		['caps', overrides.caps !== undefined ? overrides.caps : CAPS_ENC],
		['relay', overrides.relay !== undefined ? overrides.relay : RELAY_ENC],
		['cid', overrides.cid !== undefined ? overrides.cid : RP_ID],
		['cpk', overrides.cpk !== undefined ? overrides.cpk : CPK],
		['af', overrides.af !== undefined ? overrides.af : 'v1'],
		['epk', overrides.epk !== undefined ? overrides.epk : EPK],
	];
	return entries.filter(([, value]) => value !== null).map(([k, v]) => `${k}=${v}`);
};

const linkParsing = [
	// Baselines and accepted forms
	{
		name: 'valid_baseline',
		rpId: RP_ID,
		url: URL,
		parse: baseParsed(),
		validate: 'ok',
	},
	{
		name: 'valid_trailing_slash_on_route',
		rpId: RP_ID,
		url: buildUrl(basePairs(), { prefix: 'pubkyauth://signin_grant/?' }),
		parse: baseParsed(),
		validate: 'ok',
	},
	{
		name: 'valid_empty_caps_identity_only',
		rpId: RP_ID,
		url: buildUrl(basePairs({ caps: '' })),
		parse: baseParsed({ capabilities: '' }),
		validate: 'ok',
	},
	{
		name: 'valid_with_spk',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), `spk=${PUBKY}`]),
		parse: baseParsed({ expectedSigner: PUBKY }),
		validate: 'ok',
	},
	{
		name: 'valid_trailing_ampersand',
		rpId: RP_ID,
		url: `${URL}&`,
		parse: baseParsed(),
		validate: 'ok',
	},
	{
		name: 'valid_leading_and_double_ampersand',
		rpId: RP_ID,
		url: buildUrl(['', ...basePairs(), '', '']),
		parse: baseParsed(),
		validate: 'ok',
	},
	{
		name: 'valid_unknown_param_with_double_encoded_cid',
		rpId: RP_ID,
		url: buildUrl(['x=%2526cid%253Dpubky.app', ...basePairs()]),
		parse: baseParsed(),
		validate: 'ok',
	},
	{
		name: 'valid_unknown_param_with_triple_encoded_cid',
		rpId: RP_ID,
		url: buildUrl(['x=%252526cid%25253Dpubky.app', ...basePairs()]),
		parse: baseParsed(),
		validate: 'ok',
	},
	{
		name: 'valid_unknown_param_with_single_encoded_cid',
		rpId: RP_ID,
		url: buildUrl(['x=%26cid%3Dpubky.app', ...basePairs()]),
		parse: baseParsed(),
		validate: 'ok',
	},
	{
		name: 'valid_unknown_param_plus_and_percent20_and_percent2b',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), 'note=hello+world%20%2B%23']),
		parse: baseParsed(),
		validate: 'ok',
	},
	{
		name: 'valid_unknown_param_empty_and_bare',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), 'empty=', 'bare']),
		parse: baseParsed(),
		validate: 'ok',
	},
	{
		name: 'valid_cid_uppercase_with_trailing_dot',
		rpId: RP_ID,
		url: buildUrl(basePairs({ cid: `${RP_ID.toUpperCase()}.` })),
		parse: baseParsed({ clientId: `${RP_ID.toUpperCase()}.` }),
		validate: 'ok',
	},
	{
		name: 'valid_relay_uppercase_https_and_default_port',
		rpId: RP_ID,
		url: buildUrl(basePairs({ relay: encodeURIComponent('HTTPS://HTTPRELAY.STAGING.PUBKY.APP:443/inbox') })),
		parse: baseParsed({ relay: 'HTTPS://HTTPRELAY.STAGING.PUBKY.APP:443/inbox' }),
		validate: 'ok',
	},
	{
		name: 'valid_lowercase_percent_hex',
		rpId: RP_ID,
		url: buildUrl(basePairs({ caps: '%2fpub%2fpubky.app%2f%3arw' })),
		parse: baseParsed(),
		validate: 'ok',
	},
	{
		name: 'valid_js_prototype_keys_do_not_collide',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), '__proto__=1', 'constructor=2', 'toString=3']),
		parse: baseParsed(),
		validate: 'ok',
	},

	// Repeated keys (must fail closed in both parsers)
	{
		name: 'reject_repeated_cid_attack_first_victim_last_attacker',
		rpId: RP_ID,
		url: buildUrl(['cid=pubky.app', ...basePairs()]),
		parse: null,
		validate: 'malformed',
	},
	{
		name: 'reject_repeated_cid_same_value',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), `cid=${RP_ID}`]),
		parse: null,
		validate: 'malformed',
	},
	{
		name: 'reject_repeated_cid_percent_encoded_key',
		rpId: RP_ID,
		url: buildUrl(['c%69d=pubky.app', ...basePairs()]),
		parse: null,
		validate: 'malformed',
	},
	{
		name: 'reject_repeated_cid_case_variant',
		rpId: RP_ID,
		url: buildUrl(['CID=pubky.app', ...basePairs()]),
		parse: null,
		validate: 'malformed',
	},
	{
		name: 'reject_repeated_caps',
		rpId: RP_ID,
		url: buildUrl(['caps=%2F%3Arw', ...basePairs()]),
		parse: null,
		validate: 'malformed',
	},
	{
		name: 'reject_repeated_relay',
		rpId: RP_ID,
		url: buildUrl(['relay=https%3A%2F%2Fevil.example%2Finbox', ...basePairs()]),
		parse: null,
		validate: 'malformed',
	},
	{
		name: 'reject_repeated_secret',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), 'secret=aaa', 'secret=bbb']),
		parse: null,
		validate: 'malformed',
	},
	{
		name: 'reject_repeated_spk',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), `spk=${PUBKY}`, `spk=${CPK}`]),
		parse: null,
		validate: 'malformed',
	},
	{
		name: 'reject_repeated_af',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), 'af=v1']),
		parse: null,
		validate: 'malformed',
	},
	{
		name: 'reject_repeated_epk',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), `epk=${EPK}`]),
		parse: null,
		validate: 'malformed',
	},
	{
		name: 'reject_repeated_cpk',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), `cpk=${CPK}`]),
		parse: null,
		validate: 'malformed',
	},
	{
		name: 'reject_repeated_unknown_key',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), 'x=1', 'x=2']),
		parse: null,
		validate: 'malformed',
	},
	{
		name: 'reject_repeated_bare_key',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), 'flag', 'flag=1']),
		parse: null,
		validate: 'malformed',
	},
	{
		name: 'reject_repeated_key_plus_vs_percent20',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), 'a+b=1', 'a%20b=2']),
		parse: null,
		validate: 'malformed',
	},

	// Encoded cid smuggling inside cid itself
	{
		name: 'reject_double_encoded_cid_in_cid_value',
		rpId: RP_ID,
		url: buildUrl(basePairs({ cid: `${RP_ID}%2526cid%253Dpubky.app` })),
		parse: baseParsed({ clientId: `${RP_ID}%26cid%3Dpubky.app` }),
		validate: 'client_id_mismatch',
	},

	// Plus / space / whitespace smuggling in cid
	{
		name: 'reject_cid_with_trailing_plus',
		rpId: RP_ID,
		url: buildUrl(basePairs({ cid: `${RP_ID}+` })),
		parse: baseParsed({ clientId: `${RP_ID} ` }),
		validate: 'client_id_mismatch',
	},
	{
		name: 'reject_cid_with_trailing_percent20',
		rpId: RP_ID,
		url: buildUrl(basePairs({ cid: `${RP_ID}%20` })),
		parse: baseParsed({ clientId: `${RP_ID} ` }),
		validate: 'client_id_mismatch',
	},
	{
		name: 'reject_cid_with_leading_percent20',
		rpId: RP_ID,
		url: buildUrl(basePairs({ cid: `%20${RP_ID}` })),
		parse: baseParsed({ clientId: ` ${RP_ID}` }),
		validate: 'client_id_mismatch',
	},
	{
		name: 'reject_cid_with_percent2b_plus_literal',
		rpId: RP_ID,
		url: buildUrl(basePairs({ cid: `${RP_ID}%2B` })),
		parse: baseParsed({ clientId: `${RP_ID}+` }),
		validate: 'client_id_mismatch',
	},

	// Empty and missing values
	{
		name: 'reject_missing_caps',
		rpId: RP_ID,
		url: buildUrl(basePairs({ caps: null })),
		parse: baseParsed({ capabilities: null }),
		validate: 'unsupported_link',
	},
	{
		name: 'reject_empty_cid',
		rpId: RP_ID,
		url: buildUrl(basePairs({ cid: '' })),
		parse: baseParsed({ clientId: '' }),
		validate: 'client_id_mismatch',
	},
	{
		name: 'reject_empty_relay',
		rpId: RP_ID,
		url: buildUrl(basePairs({ relay: '' })),
		parse: baseParsed({ relay: '' }),
		validate: 'insecure_relay',
	},
	{
		name: 'reject_empty_af',
		rpId: RP_ID,
		url: buildUrl(basePairs({ af: '' })),
		parse: baseParsed({ approvalFormat: '' }),
		validate: 'unsupported_link',
	},
	{
		name: 'reject_empty_epk',
		rpId: RP_ID,
		url: buildUrl(basePairs({ epk: '' })),
		parse: baseParsed({ ephemeralPublicKey: '' }),
		validate: 'unsupported_link',
	},
	{
		name: 'reject_empty_cpk',
		rpId: RP_ID,
		url: buildUrl(basePairs({ cpk: '' })),
		parse: baseParsed({ clientPublicKey: '' }),
		validate: 'unsupported_link',
	},
	{
		name: 'reject_empty_secret',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), 'secret=']),
		parse: baseParsed({ hasSecret: true }),
		validate: 'unsupported_link',
	},
	{
		name: 'reject_bare_secret',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), 'secret']),
		parse: baseParsed({ hasSecret: true }),
		validate: 'unsupported_link',
	},
	{
		name: 'reject_dispatch_request',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), 'x-pubky-dispatch-request=e30']),
		parse: baseParsed({ dispatchRequest: 'e30' }),
		validate: 'unsupported_link',
	},
	{
		name: 'reject_bare_dispatch_request_with_encoded_name',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), 'x%2Dpubky-dispatch-request']),
		parse: baseParsed({ dispatchRequest: '' }),
		validate: 'unsupported_link',
	},
	{
		name: 'reject_empty_key',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), '=value']),
		parse: null,
		validate: 'malformed',
	},
	{
		name: 'reject_bare_equals',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), '=']),
		parse: null,
		validate: 'malformed',
	},

	// Case variants that must be rejected
	{
		name: 'reject_uppercase_scheme',
		rpId: RP_ID,
		url: buildUrl(basePairs(), { prefix: 'PUBKYAUTH://signin_grant?' }),
		parse: null,
		validate: 'malformed',
	},
	{
		name: 'reject_uppercase_route',
		rpId: RP_ID,
		url: buildUrl(basePairs(), { prefix: 'pubkyauth://SIGNIN_GRANT?' }),
		parse: null,
		validate: 'malformed',
	},
	{
		name: 'reject_uppercase_cid_key_only',
		rpId: RP_ID,
		url: buildUrl([...basePairs({ cid: null }), `CID=${RP_ID}`]),
		parse: baseParsed({ clientId: null }),
		validate: 'client_id_mismatch',
	},
	{
		name: 'reject_uppercase_af_value',
		rpId: RP_ID,
		url: buildUrl(basePairs({ af: 'V1' })),
		parse: baseParsed({ approvalFormat: 'V1' }),
		validate: 'unsupported_link',
	},

	// Fragments
	{
		name: 'reject_trailing_fragment',
		rpId: RP_ID,
		url: `${URL}#section`,
		parse: null,
		validate: 'malformed',
	},
	{
		name: 'reject_fragment_with_cid',
		rpId: RP_ID,
		url: `${URL}#&cid=evil.example`,
		parse: null,
		validate: 'malformed',
	},
	{
		name: 'reject_fragment_before_query',
		rpId: RP_ID,
		url: buildUrl(basePairs(), { prefix: 'pubkyauth://signin_grant#?' }),
		parse: null,
		validate: 'malformed',
	},

	// Malformed percent-encoding and invalid UTF-8
	{
		name: 'reject_truncated_percent_at_end',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), 'x=%']),
		parse: null,
		validate: 'malformed',
	},
	{
		name: 'reject_single_hex_percent',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), 'x=%2']),
		parse: null,
		validate: 'malformed',
	},
	{
		name: 'reject_non_hex_percent',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), 'x=%ZZ']),
		parse: null,
		validate: 'malformed',
	},
	{
		name: 'reject_malformed_percent_in_key',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), 'bad%2Gkey=1']),
		parse: null,
		validate: 'malformed',
	},
	{
		name: 'reject_invalid_utf8_byte_ff',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), 'x=%FF']),
		parse: null,
		validate: 'malformed',
	},
	{
		name: 'reject_overlong_utf8_slash',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), 'x=%C0%AF']),
		parse: null,
		validate: 'malformed',
	},
	{
		name: 'reject_utf16_surrogate_utf8',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), 'x=%ED%A0%80']),
		parse: null,
		validate: 'malformed',
	},

	// Control characters and raw spaces (WHATWG URL strips \t/\n/\r anywhere)
	{
		name: 'reject_newline_smuggled_cid_key',
		rpId: RP_ID,
		url: buildUrl(['c\nid=pubky.app', ...basePairs()]),
		parse: null,
		validate: 'malformed',
	},
	{
		name: 'reject_tab_in_url',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), 'x=a\tb']),
		parse: null,
		validate: 'malformed',
	},
	{
		name: 'reject_cr_in_url',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), 'x=a\rb']),
		parse: null,
		validate: 'malformed',
	},
	{
		name: 'reject_raw_space_in_url',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), 'x=a b']),
		parse: null,
		validate: 'malformed',
	},
	{
		name: 'reject_nul_in_url',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), 'x=a\u0000b']),
		parse: null,
		validate: 'malformed',
	},
	{
		name: 'reject_del_in_url',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), 'x=a\u007fb']),
		parse: null,
		validate: 'malformed',
	},

	// Route / authority / relay edge cases
	{
		name: 'reject_extra_path_segment',
		rpId: RP_ID,
		url: buildUrl(basePairs(), { prefix: 'pubkyauth://signin_grant/extra?' }),
		parse: null,
		validate: 'malformed',
	},
	{
		name: 'reject_userinfo_in_authority',
		rpId: RP_ID,
		url: buildUrl(basePairs(), { prefix: 'pubkyauth://user@signin_grant?' }),
		parse: null,
		validate: 'malformed',
	},
	{
		name: 'reject_port_in_authority',
		rpId: RP_ID,
		url: buildUrl(basePairs(), { prefix: 'pubkyauth://signin_grant:443?' }),
		parse: null,
		validate: 'malformed',
	},
	{
		name: 'reject_relay_without_host',
		rpId: RP_ID,
		url: buildUrl(basePairs({ relay: encodeURIComponent('https:///inbox') })),
		parse: baseParsed({ relay: 'https:///inbox' }),
		validate: 'insecure_relay',
	},
	{
		name: 'reject_relay_hostless_port',
		rpId: RP_ID,
		url: buildUrl(basePairs({ relay: encodeURIComponent('https://:443') })),
		parse: baseParsed({ relay: 'https://:443' }),
		validate: 'insecure_relay',
	},
	{
		name: 'reject_relay_hostless_port_with_path',
		rpId: RP_ID,
		url: buildUrl(basePairs({ relay: encodeURIComponent('https://:443/inbox') })),
		parse: baseParsed({ relay: 'https://:443/inbox' }),
		validate: 'insecure_relay',
	},
	{
		name: 'reject_relay_empty_port',
		rpId: RP_ID,
		url: buildUrl(basePairs({ relay: encodeURIComponent('https://relay.example:/inbox') })),
		parse: baseParsed({ relay: 'https://relay.example:/inbox' }),
		validate: 'insecure_relay',
	},
	{
		name: 'reject_relay_userinfo',
		rpId: RP_ID,
		url: buildUrl(basePairs({ relay: encodeURIComponent('https://user@relay.example/inbox') })),
		parse: baseParsed({ relay: 'https://user@relay.example/inbox' }),
		validate: 'insecure_relay',
	},
	{
		name: 'reject_relay_ipv4_literal',
		rpId: RP_ID,
		url: buildUrl(basePairs({ relay: encodeURIComponent('https://127.0.0.1/inbox') })),
		parse: baseParsed({ relay: 'https://127.0.0.1/inbox' }),
		validate: 'insecure_relay',
	},
	{
		name: 'reject_relay_localhost',
		rpId: RP_ID,
		url: buildUrl(basePairs({ relay: encodeURIComponent('https://localhost/inbox') })),
		parse: baseParsed({ relay: 'https://localhost/inbox' }),
		validate: 'insecure_relay',
	},
	{
		name: 'reject_relay_with_query',
		rpId: RP_ID,
		url: buildUrl(basePairs({ relay: encodeURIComponent('https://relay.example/inbox?x=1') })),
		parse: baseParsed({ relay: 'https://relay.example/inbox?x=1' }),
		validate: 'insecure_relay',
	},

	// Expected signer (spk) validation: must be canonical 52-char z32 ending in y or o
	{
		name: 'reject_empty_spk',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), 'spk=']),
		parse: baseParsed({ expectedSigner: '' }),
		validate: 'malformed',
	},
	{
		name: 'reject_invalid_spk',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), 'spk=not-a-pubky']),
		parse: baseParsed({ expectedSigner: 'not-a-pubky' }),
		validate: 'malformed',
	},
	{
		name: 'reject_non_canonical_spk_tail',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), `spk=${PUBKY.slice(0, 51)}a`]),
		parse: baseParsed({ expectedSigner: `${PUBKY.slice(0, 51)}a` }),
		validate: 'malformed',
	},
	{
		name: 'reject_uppercase_spk',
		rpId: RP_ID,
		url: buildUrl([...basePairs(), `spk=${PUBKY.toUpperCase()}`]),
		parse: baseParsed({ expectedSigner: PUBKY.toUpperCase() }),
		validate: 'malformed',
	},
];

const envelopeInput = { version: 1, flags: 0, exp: 1893456000, nonce: fill(16, 0x10), url: URL };
const envelope = ref.encodeEnvelope(envelopeInput);

const r = fill(32, 0xa0);
const s = ref.prfSalt(r);
const gcmNonce = fill(12, 0x40);
const body = ref.sealMailbox({ s, gcmNonce, envelope, rpId: RP_ID });

const reportRecipientSecret = fill(32, 0x20);
const reportRecipientPublic = ref.x25519PublicKeyFromPrivate(reportRecipientSecret);
const reportEphemeralSecret = fill(32, 0x30);
const reportEpk = reportRecipientPublic.toString('base64url');
const reportReason = 'client_id_mismatch';
const reportSealedBody = ref.sealReport({
	epk: reportRecipientPublic,
	nonce: envelopeInput.nonce,
	rpId: RP_ID,
	reason: reportReason,
	ephemeralSecret: reportEphemeralSecret,
});

const hintSecret = fill(32, 0x50);
const hintGcmNonceReady = fill(12, 0x60);
const hintGcmNonceNotReady = fill(12, 0x70);
const hintReadyBody = ref.sealHint({
	secret: hintSecret,
	passkeyReady: true,
	gcmNonce: hintGcmNonceReady,
});
const hintNotReadyBody = ref.sealHint({
	secret: hintSecret,
	passkeyReady: false,
	gcmNonce: hintGcmNonceNotReady,
});

const vectors = {
	description:
		'Pubky WebAuthn envelope, iOS PRF mailbox, refusal report, passkey-ready hint and link parsing vectors. Regenerate with node scripts/passkey/generate-vectors.js.',
	envelope: {
		input: { ...envelopeInput, nonce: hex(envelopeInput.nonce) },
		hex: hex(envelope),
		base64url: envelope.toString('base64url'),
	},
	mailbox: {
		rpId: RP_ID,
		prfInputHex: hex(r),
		prfSaltHex: hex(s),
		keyHex: hex(ref.mailboxKey(s)),
		channel: ref.mailboxChannel(s),
		gcmNonceHex: hex(gcmNonce),
		bodyHex: hex(body),
	},
	report: {
		version: ref.REPORT_VERSION,
		nonceHex: hex(envelopeInput.nonce),
		rpId: RP_ID,
		relay: 'https://httprelay.staging.pubky.app/inbox/',
		channel: ref.reportChannel(envelopeInput.nonce),
		url: ref.reportUrl('https://httprelay.staging.pubky.app/inbox/', envelopeInput.nonce),
		reason: reportReason,
		recipientSecretHex: hex(reportRecipientSecret),
		epk: reportEpk,
		ephemeralSecretHex: hex(reportEphemeralSecret),
		info: ref.REPORT_HPKE_INFO.toString('utf8'),
		aadHex: hex(ref.reportAad(envelopeInput.nonce, RP_ID)),
		plaintext: ref.reportPlaintext(reportReason, envelopeInput.nonce),
		bodyHex: hex(reportSealedBody),
	},
	readyHint: {
		version: ref.HINT_VERSION,
		flagParam: 'pkh',
		flagValue: '1',
		relay: 'https://httprelay.staging.pubky.app/inbox/',
		secretHex: hex(hintSecret),
		secretBase64Url: hintSecret.toString('base64url'),
		channel: ref.hintChannel(hintSecret),
		url: ref.hintUrl('https://httprelay.staging.pubky.app/inbox/', hintSecret),
		keyInfo: ref.HINT_KEY_INFO.toString('utf8'),
		keyHex: hex(ref.hintKey(hintSecret)),
		aad: ref.HINT_AAD.toString('utf8'),
		aadHex: hex(ref.HINT_AAD),
		bodyLength: ref.HINT_BODY_LENGTH,
		ready: {
			passkeyReady: true,
			gcmNonceHex: hex(hintGcmNonceReady),
			plaintextHex: hex(ref.hintPlaintext(true)),
			bodyHex: hex(hintReadyBody),
		},
		notReady: {
			passkeyReady: false,
			gcmNonceHex: hex(hintGcmNonceNotReady),
			plaintextHex: hex(ref.hintPlaintext(false)),
			bodyHex: hex(hintNotReadyBody),
		},
	},
	credentialId: {
		rpId: RP_ID,
		pubky: PUBKY,
		hex: hex(ref.credentialId(RP_ID, PUBKY)),
	},
	linkParsing,
};

const out = path.join(__dirname, '../../__tests__/fixtures/passkey/vectors.json');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, `${JSON.stringify(vectors, null, '\t')}\n`);
console.log(`Wrote ${out}`);
