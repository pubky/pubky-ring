import { webcrypto } from 'crypto';
import vectors from './fixtures/passkey/vectors.json';
import {
	PASSKEY_READY_HINT_BODY_LENGTH,
	PASSKEY_READY_HINT_DOMAIN,
	PASSKEY_READY_HINT_FLAG_PARAM,
	PASSKEY_READY_HINT_FLAG_VALUE,
	PASSKEY_READY_HINT_TIMEOUT_MS,
	PASSKEY_READY_HINT_VERSION,
	parsePasskeyReadyHintTarget,
	passkeyReadyHintChannel,
	publishPasskeyReadyHint,
	type SealPasskeyReadyHintFn,
} from '../src/passkey/readyHint';
import type { PasskeyProviderStatus } from '../src/passkey/native';

const reference = require('../scripts/passkey/protocol-reference');

const secretBytes = new Uint8Array(Buffer.from(vectors.readyHint.secretHex, 'hex'));
const readyNonce = new Uint8Array(Buffer.from(vectors.readyHint.ready.gcmNonceHex, 'hex'));
const notReadyNonce = new Uint8Array(Buffer.from(vectors.readyHint.notReady.gcmNonceHex, 'hex'));

const makeAuthUrl = ({
	route = 'signin_grant',
	relay = vectors.readyHint.relay,
	secret = vectors.readyHint.secretBase64Url,
	extra = `${PASSKEY_READY_HINT_FLAG_PARAM}=${PASSKEY_READY_HINT_FLAG_VALUE}`,
}: {
	route?: string;
	relay?: string | null;
	secret?: string | null;
	extra?: string | null;
} = {}): string => {
	const parts = ['caps=%2Fpub%2Fpubky.app%2F%3Arw'];
	if (relay !== null) parts.push(`relay=${encodeURIComponent(relay)}`);
	if (secret !== null) parts.push(`secret=${encodeURIComponent(secret)}`);
	if (extra !== null) parts.push(extra);
	return `pubkyauth://${route}?${parts.join('&')}`;
};

const refSeal: SealPasskeyReadyHintFn = async ({ secret, passkeyReady }) =>
	new Uint8Array(
		reference.sealHint({
			secret: Buffer.from(secret, 'base64url'),
			passkeyReady,
			gcmNonce: passkeyReady ? readyNonce : notReadyNonce,
		}),
	);

const statusOf = (overrides: Partial<PasskeyProviderStatus> = {}): (() => Promise<PasskeyProviderStatus>) =>
	jest.fn(async () => ({
		supported: true,
		enabled: true,
		prfSupported: true,
		...overrides,
	}));

/** WebCrypto reader matching the exact steps pubky-app implements in browsers. */
const openHintWithWebCrypto = async ({
	secret,
	body,
	aad = vectors.readyHint.aad,
}: {
	secret: Uint8Array;
	body: Uint8Array;
	aad?: string;
}): Promise<boolean> => {
	if (body.length !== PASSKEY_READY_HINT_BODY_LENGTH || body[0] !== PASSKEY_READY_HINT_VERSION) {
		throw new Error('Invalid hint framing');
	}
	const subtle = webcrypto.subtle;
	const iv = body.slice(1, 13);
	const ciphertextWithTag = body.slice(13);
	const ikm = await subtle.importKey('raw', Buffer.from(secret), 'HKDF', false, ['deriveKey']);
	const key = await subtle.deriveKey(
		{
			name: 'HKDF',
			hash: 'SHA-256',
			salt: new Uint8Array(0),
			info: Buffer.from(`${PASSKEY_READY_HINT_DOMAIN}/key`, 'utf8'),
		},
		ikm,
		{ name: 'AES-GCM', length: 256 },
		false,
		['decrypt'],
	);
	const plaintext = new Uint8Array(
		await subtle.decrypt(
			{
				name: 'AES-GCM',
				iv: Buffer.from(iv),
				additionalData: Buffer.from(aad, 'utf8'),
			},
			key,
			Buffer.from(ciphertextWithTag),
		),
	);
	if (
		plaintext.length !== 2 ||
		plaintext[0] !== PASSKEY_READY_HINT_VERSION ||
		(plaintext[1] !== 0x00 && plaintext[1] !== 0x01)
	) {
		throw new Error('Invalid hint payload');
	}
	return plaintext[1] === 0x01;
};

describe('passkey-ready hint wire format & vectors', () => {
	it('matches the shared test vectors for channel, key, and fixed-size encrypted bodies', async () => {
		expect(passkeyReadyHintChannel(secretBytes)).toBe(vectors.readyHint.channel);
		expect(reference.hintChannel(secretBytes)).toBe(vectors.readyHint.channel);
		expect(reference.hintKey(secretBytes).toString('hex')).toBe(vectors.readyHint.keyHex);
		expect(parsePasskeyReadyHintTarget(makeAuthUrl())).toEqual({
			url: vectors.readyHint.url,
			secret: vectors.readyHint.secretBase64Url,
		});

		const readyBody = reference.sealHint({
			secret: secretBytes,
			passkeyReady: true,
			gcmNonce: readyNonce,
		});
		const notReadyBody = reference.sealHint({
			secret: secretBytes,
			passkeyReady: false,
			gcmNonce: notReadyNonce,
		});

		expect(readyBody.length).toBe(PASSKEY_READY_HINT_BODY_LENGTH);
		expect(notReadyBody.length).toBe(PASSKEY_READY_HINT_BODY_LENGTH);
		expect(readyBody.toString('hex')).toBe(vectors.readyHint.ready.bodyHex);
		expect(notReadyBody.toString('hex')).toBe(vectors.readyHint.notReady.bodyHex);

		expect(reference.openHint({ secret: secretBytes, body: readyBody })).toBe(true);
		expect(reference.openHint({ secret: secretBytes, body: notReadyBody })).toBe(false);

		// Byte-for-byte WebCrypto compatibility check for pubky-app.
		await expect(
			openHintWithWebCrypto({ secret: secretBytes, body: new Uint8Array(readyBody) }),
		).resolves.toBe(true);
		await expect(
			openHintWithWebCrypto({ secret: secretBytes, body: new Uint8Array(notReadyBody) }),
		).resolves.toBe(false);
	});

	it('rejects tampered bodies, wrong secrets, wrong AAD, and invalid lengths', async () => {
		const validBody = new Uint8Array(Buffer.from(vectors.readyHint.ready.bodyHex, 'hex'));

		const wrongSecret = new Uint8Array(secretBytes);
		wrongSecret[0] = (wrongSecret[0] + 1) % 256;
		expect(() => reference.openHint({ secret: wrongSecret, body: validBody })).toThrow();
		await expect(openHintWithWebCrypto({ secret: wrongSecret, body: validBody })).rejects.toThrow();

		const wrongVersion = new Uint8Array(validBody);
		wrongVersion[0] = 2;
		expect(() => reference.openHint({ secret: secretBytes, body: wrongVersion })).toThrow();
		await expect(openHintWithWebCrypto({ secret: secretBytes, body: wrongVersion })).rejects.toThrow();

		const tamperedCiphertext = new Uint8Array(validBody);
		tamperedCiphertext[14] = (tamperedCiphertext[14] + 1) % 256;
		expect(() => reference.openHint({ secret: secretBytes, body: tamperedCiphertext })).toThrow();
		await expect(
			openHintWithWebCrypto({ secret: secretBytes, body: tamperedCiphertext }),
		).rejects.toThrow();

		const tamperedTag = new Uint8Array(validBody);
		tamperedTag[tamperedTag.length - 1] = (tamperedTag[tamperedTag.length - 1] + 1) % 256;
		expect(() => reference.openHint({ secret: secretBytes, body: tamperedTag })).toThrow();
		await expect(openHintWithWebCrypto({ secret: secretBytes, body: tamperedTag })).rejects.toThrow();

		await expect(
			openHintWithWebCrypto({
				secret: secretBytes,
				body: validBody,
				aad: 'pubky-ring-passkey-hint-v1/wrong-aad',
			}),
		).rejects.toThrow();

		expect(() =>
			reference.openHint({ secret: secretBytes, body: validBody.slice(0, validBody.length - 1) }),
		).toThrow();
		expect(() =>
			reference.openHint({ secret: secretBytes, body: new Uint8Array([...validBody, 0]) }),
		).toThrow();
	});
});

describe('passkey-ready hint gating & transport', () => {
	it('does nothing when the capability flag is absent', async () => {
		const fetchImpl = jest.fn();
		const getProviderStatus = statusOf();
		const sealHint = jest.fn(refSeal);
		const isPlatformSupported = jest.fn(() => true);

		const sent = await publishPasskeyReadyHint({
			authUrl: makeAuthUrl({ extra: null }),
			isDeeplink: true,
			fetchImpl: fetchImpl as unknown as typeof fetch,
			getProviderStatus,
			sealHint,
			isPlatformSupported,
		});

		expect(sent).toBe(false);
		expect(isPlatformSupported).not.toHaveBeenCalled();
		expect(getProviderStatus).not.toHaveBeenCalled();
		expect(sealHint).not.toHaveBeenCalled();
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it.each(['pkh=0', 'pkh=', 'PKH=1', 'pkh=1&pkh=1', 'pkh=1&PKH=1'])(
		'ignores invalid or duplicated capability flags (%s)',
		extra => {
			expect(parsePasskeyReadyHintTarget(makeAuthUrl({ extra }))).toBeNull();
		},
	);

	it.each([false, undefined])('does nothing when sign-in is not a same-device deeplink (isDeeplink=%s)', async isDeeplink => {
		const fetchImpl = jest.fn();
		const getProviderStatus = statusOf();
		const sealHint = jest.fn(refSeal);

		const sent = await publishPasskeyReadyHint({
			authUrl: makeAuthUrl(),
			isDeeplink,
			fetchImpl: fetchImpl as unknown as typeof fetch,
			getProviderStatus,
			sealHint,
			isPlatformSupported: () => true,
		});

		expect(sent).toBe(false);
		expect(getProviderStatus).not.toHaveBeenCalled();
		expect(sealHint).not.toHaveBeenCalled();
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it('accepts signin_grant, signin, and legacy root sign-in routes, and rejects signup routes', () => {
		expect(parsePasskeyReadyHintTarget(makeAuthUrl({ route: 'signin_grant' }))?.url).toBe(
			vectors.readyHint.url,
		);
		expect(parsePasskeyReadyHintTarget(makeAuthUrl({ route: 'signin' }))?.url).toBe(
			vectors.readyHint.url,
		);
		expect(parsePasskeyReadyHintTarget(makeAuthUrl({ route: '' }))?.url).toBe(vectors.readyHint.url);
		expect(parsePasskeyReadyHintTarget(makeAuthUrl({ route: 'signup_grant' }))).toBeNull();
		expect(parsePasskeyReadyHintTarget(makeAuthUrl({ route: 'signup' }))).toBeNull();
		expect(parsePasskeyReadyHintTarget(`${makeAuthUrl()}#frag`)).toBeNull();
	});

	it('rejects disallowed relays and invalid or missing secrets', () => {
		for (const relay of ['http://httprelay.pubky.app/inbox', 'https://localhost/inbox']) {
			expect(parsePasskeyReadyHintTarget(makeAuthUrl({ relay }))).toBeNull();
		}

		expect(parsePasskeyReadyHintTarget(makeAuthUrl({ secret: null }))).toBeNull();
		expect(parsePasskeyReadyHintTarget(makeAuthUrl({ secret: '' }))).toBeNull();
		expect(parsePasskeyReadyHintTarget(makeAuthUrl({ secret: 'AQID' }))).toBeNull();
		expect(parsePasskeyReadyHintTarget(makeAuthUrl({ secret: 'not!valid!base64' }))).toBeNull();
	});

	it('does nothing on unsupported platforms (e.g. iOS 17 or Android < 34)', async () => {
		const fetchImpl = jest.fn();
		const getProviderStatus = statusOf();
		const sealHint = jest.fn(refSeal);

		const sent = await publishPasskeyReadyHint({
			authUrl: makeAuthUrl(),
			isDeeplink: true,
			fetchImpl: fetchImpl as unknown as typeof fetch,
			getProviderStatus,
			sealHint,
			isPlatformSupported: () => false,
		});

		expect(sent).toBe(false);
		expect(getProviderStatus).not.toHaveBeenCalled();
		expect(sealHint).not.toHaveBeenCalled();
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it.each<{ label: string; status: PasskeyProviderStatus }>([
		{ label: 'supported=false', status: { supported: false, enabled: true, prfSupported: true } },
		{ label: 'prfSupported=false', status: { supported: true, enabled: true, prfSupported: false } },
		{ label: 'enabled=null', status: { supported: true, enabled: null, prfSupported: true } },
	])('does nothing when provider status is ineligible ($label)', async ({ status }) => {
		const fetchImpl = jest.fn();
		const sealHint = jest.fn(refSeal);

		const sent = await publishPasskeyReadyHint({
			authUrl: makeAuthUrl(),
			isDeeplink: true,
			fetchImpl: fetchImpl as unknown as typeof fetch,
			getProviderStatus: async () => status,
			sealHint,
			isPlatformSupported: () => true,
		});

		expect(sent).toBe(false);
		expect(sealHint).not.toHaveBeenCalled();
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it.each([
		{ enabled: true, expectedHex: vectors.readyHint.ready.bodyHex },
		{ enabled: false, expectedHex: vectors.readyHint.notReady.bodyHex },
	])(
		'posts a fixed 31-byte encrypted payload when enabled=$enabled without logging',
		async ({ enabled, expectedHex }) => {
			const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
			const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
			const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
			try {
				const fetchImpl = jest.fn(async () => ({ ok: true, redirected: false }) as Response);
				const sent = await publishPasskeyReadyHint({
					authUrl: makeAuthUrl(),
					isDeeplink: true,
					fetchImpl,
					getProviderStatus: statusOf({ enabled }),
					sealHint: refSeal,
					isPlatformSupported: () => true,
				});

				expect(sent).toBe(true);
				expect(fetchImpl).toHaveBeenCalledTimes(1);
				const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
				expect(url).toBe(vectors.readyHint.url);
				expect(init.method).toBe('POST');
				expect(init.redirect).toBe('error');
				expect((init.headers as Record<string, string>)['Content-Type']).toBe(
					'application/octet-stream',
				);
				const body = init.body as Uint8Array;
				expect(body.length).toBe(PASSKEY_READY_HINT_BODY_LENGTH);
				expect(Buffer.from(body).toString('hex')).toBe(expectedHex);
				expect(logSpy).not.toHaveBeenCalled();
				expect(warnSpy).not.toHaveBeenCalled();
				expect(errorSpy).not.toHaveBeenCalled();
			} finally {
				logSpy.mockRestore();
				warnSpy.mockRestore();
				errorSpy.mockRestore();
			}
		},
	);

	it.each<{ label: string; sealHint: SealPasskeyReadyHintFn }>([
		{ label: 'returns null', sealHint: async () => null },
		{ label: 'returns truncated bytes', sealHint: async () => new Uint8Array(30) },
		{ label: 'returns oversized bytes', sealHint: async () => new Uint8Array(32) },
		{
			label: 'throws',
			sealHint: async () => {
				throw new Error('crypto error');
			},
		},
	])('fails closed and never sends plaintext when sealHint $label', async ({ sealHint }) => {
		const fetchImpl = jest.fn();
		const sent = await publishPasskeyReadyHint({
			authUrl: makeAuthUrl(),
			isDeeplink: true,
			fetchImpl: fetchImpl as unknown as typeof fetch,
			getProviderStatus: statusOf({ enabled: true }),
			sealHint,
			isPlatformSupported: () => true,
		});

		expect(sent).toBe(false);
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it.each<{
		label: string;
		fetchImpl?: jest.Mock;
		getProviderStatus?: () => Promise<PasskeyProviderStatus>;
	}>([
		{ label: 'redirects', fetchImpl: jest.fn(async () => ({ ok: true, redirected: true }) as Response) },
		{
			label: 'URL mismatch redirects',
			fetchImpl: jest.fn(
				async () => ({ ok: true, redirected: false, url: 'https://evil.example/steal' }) as Response,
			),
		},
		{ label: 'HTTP errors', fetchImpl: jest.fn(async () => ({ ok: false, redirected: false }) as Response) },
		{
			label: 'network errors',
			fetchImpl: jest.fn(async () => {
				throw new Error('offline');
			}),
		},
		{
			label: 'status errors',
			fetchImpl: jest.fn(),
			getProviderStatus: async () => {
				throw new Error('bridge error');
			},
		},
	])('silently fails on $label', async ({ fetchImpl, getProviderStatus = statusOf() }) => {
		await expect(
			publishPasskeyReadyHint({
				authUrl: makeAuthUrl(),
				isDeeplink: true,
				fetchImpl,
				getProviderStatus,
				sealHint: refSeal,
				isPlatformSupported: () => true,
			}),
		).resolves.toBe(false);
	});

	it('uses the native no-redirect transport by default without calling global fetch', async () => {
		const postRelayBytes = jest.fn(async () => true);
		const globalFetchSpy = jest.spyOn(globalThis, 'fetch');
		try {
			const sent = await publishPasskeyReadyHint({
				authUrl: makeAuthUrl(),
				isDeeplink: true,
				postRelayBytes,
				getProviderStatus: statusOf({ enabled: true }),
				sealHint: refSeal,
				isPlatformSupported: () => true,
			});

			expect(sent).toBe(true);
			expect(postRelayBytes).toHaveBeenCalledTimes(1);
			expect(postRelayBytes).toHaveBeenCalledWith({
				url: vectors.readyHint.url,
				body: new Uint8Array(Buffer.from(vectors.readyHint.ready.bodyHex, 'hex')),
				timeoutMs: PASSKEY_READY_HINT_TIMEOUT_MS,
			});
			expect(globalFetchSpy).not.toHaveBeenCalled();

			postRelayBytes.mockResolvedValueOnce(false);
			await expect(
				publishPasskeyReadyHint({
					authUrl: makeAuthUrl(),
					isDeeplink: true,
					postRelayBytes,
					getProviderStatus: statusOf({ enabled: true }),
					sealHint: refSeal,
					isPlatformSupported: () => true,
				}),
			).resolves.toBe(false);

			postRelayBytes.mockRejectedValueOnce(new Error('native error'));
			await expect(
				publishPasskeyReadyHint({
					authUrl: makeAuthUrl(),
					isDeeplink: true,
					postRelayBytes,
					getProviderStatus: statusOf({ enabled: true }),
					sealHint: refSeal,
					isPlatformSupported: () => true,
				}),
			).resolves.toBe(false);
		} finally {
			globalFetchSpy.mockRestore();
		}
	});

	it('aborts silently after the short timeout without throwing', async () => {
		jest.useFakeTimers();
		try {
			const fetchImpl = jest.fn(
				(_url: RequestInfo | URL, init?: RequestInit) =>
					new Promise<Response>((_resolve, reject) => {
						init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
					}),
			);
			const posted = publishPasskeyReadyHint({
				authUrl: makeAuthUrl(),
				isDeeplink: true,
				fetchImpl,
				getProviderStatus: statusOf(),
				sealHint: refSeal,
				isPlatformSupported: () => true,
				timeoutMs: PASSKEY_READY_HINT_TIMEOUT_MS,
			});
			// Flush async getProviderStatus + sealHint before advancing the abort timer.
			await Promise.resolve();
			await Promise.resolve();
			jest.advanceTimersByTime(PASSKEY_READY_HINT_TIMEOUT_MS);
			await expect(posted).resolves.toBe(false);
		} finally {
			jest.useRealTimers();
		}
	});
});
