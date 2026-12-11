import vectors from './fixtures/passkey/vectors.json';
import { base64UrlDecode, base64UrlEncode, encodeEnvelope } from '../src/passkey/envelope';
import {
	isAllowedRelayUrl,
	postRefusalReport,
	refusePasskeyRequest,
	REPORT_TIMEOUT_MS,
	reportChannel,
	reportTargetFor,
	reportUrlFor,
	type SealRefusalReportFn,
} from '../src/passkey/report';
import { cancelPasskeyRequest } from '../src/passkey/native';

jest.mock('../src/passkey/native', () => ({
	cancelPasskeyRequest: jest.fn(async () => true),
	postPasskeyRelayBytes: jest.fn(async () => true),
	sealPasskeyReport: jest.fn(async () => null),
}));

const reference = require('../scripts/passkey/protocol-reference');

const nonce = new Uint8Array(Buffer.from(vectors.report.nonceHex, 'hex'));
const recipientSecret = Buffer.from(vectors.report.recipientSecretHex, 'hex');
const ephemeralSecret = Buffer.from(vectors.report.ephemeralSecretHex, 'hex');

const envelopeWith = (relay: string, epk: string | null = vectors.report.epk): string => {
	const epkPart = epk === null ? '' : `&epk=${epk}`;
	return base64UrlEncode(
		encodeEnvelope({
			exp: vectors.envelope.input.exp,
			nonce,
			url: `pubkyauth://signin_grant?relay=${encodeURIComponent(relay)}&cid=${vectors.report.rpId}${epkPart}`,
		}),
	);
};

const refSeal: SealRefusalReportFn = async ({ epk, nonce: nonceB64, rpId, reason }) =>
	new Uint8Array(
		reference.sealReport({
			epk,
			nonce: base64UrlDecode(nonceB64),
			rpId,
			reason,
			ephemeralSecret,
		}),
	);

const okFetch = (): jest.Mock => jest.fn(async () => ({ ok: true }) as Response);

describe('passkey encrypted refusal report', () => {
	beforeEach(() => {
		jest.clearAllMocks();
	});

	it('derives the documented channel, URL, AAD and encrypted HPKE vector', () => {
		expect(reportChannel(nonce)).toBe(vectors.report.channel);
		expect(reference.reportChannel(Buffer.from(nonce))).toBe(vectors.report.channel);
		expect(reportUrlFor(envelopeWith(vectors.report.relay))).toBe(vectors.report.url);
		expect(reportUrlFor(vectors.envelope.base64url)).toBe(
			`https://httprelay.staging.pubky.app/inbox/${vectors.report.channel}`,
		);

		const sealed = reference.sealReport({
			epk: vectors.report.epk,
			nonce,
			rpId: vectors.report.rpId,
			reason: vectors.report.reason,
			ephemeralSecret,
		});
		expect(sealed.toString('hex')).toBe(vectors.report.bodyHex);
		expect(
			reference.openReport({
				recipientSecret,
				nonce,
				rpId: vectors.report.rpId,
				body: sealed,
			}),
		).toEqual({
			v: 2,
			reason: vectors.report.reason,
			nonce: base64UrlEncode(nonce),
		});
	});

	it('rejects tampering with rpId, nonce, version, or ciphertext tag', () => {
		const body = Buffer.from(vectors.report.bodyHex, 'hex');
		expect(() =>
			reference.openReport({ recipientSecret, nonce, rpId: 'evil.example', body }),
		).toThrow();
		const wrongNonce = Buffer.from(nonce);
		wrongNonce[0] = (wrongNonce[0] + 1) % 256;
		expect(() =>
			reference.openReport({ recipientSecret, nonce: wrongNonce, rpId: vectors.report.rpId, body }),
		).toThrow();
		const wrongVersion = Buffer.from(body);
		wrongVersion[0] = 1;
		expect(() =>
			reference.openReport({ recipientSecret, nonce, rpId: vectors.report.rpId, body: wrongVersion }),
		).toThrow();
		const tamperedTag = Buffer.from(body);
		tamperedTag[tamperedTag.length - 1] = (tamperedTag[tamperedTag.length - 1] + 1) % 256;
		expect(() =>
			reference.openReport({ recipientSecret, nonce, rpId: vectors.report.rpId, body: tamperedTag }),
		).toThrow();
	});

	it('rejects disallowed relay URLs (non-https, userinfo, IP literals, localhost, query/fragment) and missing epk', () => {
		expect(isAllowedRelayUrl('https://httprelay.staging.pubky.app/inbox')).toBe(true);
		expect(isAllowedRelayUrl('https://relay.example/inbox/')).toBe(true);

		const rejectedRelays = [
			'http://relay.example/inbox',
			'https://user:pass@relay.example/inbox',
			'https://user@relay.example/inbox',
			'https://@relay.example/inbox',
			'https://127.0.0.1/inbox',
			'https://169.254.169.254/latest/meta-data',
			'https://127.1/inbox',
			'https://2130706433/inbox',
			'https://0x7f000001/inbox',
			'https://0177.0.0.1/inbox',
			'https://[::1]/inbox',
			'https://[2001:db8::1]/inbox',
			'https://localhost/inbox',
			'https://sub.localhost/inbox',
			'https://relay.example/inbox?x=1',
			'https://relay.example/inbox#frag',
			'https://relay.example/in box',
			'https://:443',
			'https://:443/inbox',
			'https://relay.example:/inbox',
			'https://relay.example:0/inbox',
			'https://relay.example:65536/inbox',
		];
		for (const relay of rejectedRelays) {
			expect(isAllowedRelayUrl(relay)).toBe(false);
			expect(reportUrlFor(envelopeWith(relay))).toBeNull();
		}

		expect(reportUrlFor(envelopeWith('https://relay.example/inbox', null))).toBeNull();
		expect(reportUrlFor(envelopeWith('https://relay.example/inbox', 'AQID'))).toBeNull();
		expect(reportUrlFor('not-an-envelope')).toBeNull();
		expect(reportUrlFor('!')).toBeNull();
	});

	it('cancels the ceremony FIRST and sends the encrypted report fire-and-forget', async () => {
		const callOrder: string[] = [];
		jest.mocked(cancelPasskeyRequest).mockImplementationOnce(async () => {
			callOrder.push('cancel');
			return true;
		});
		let resolveFetch!: (value: Response) => void;
		const fetchImpl = jest.fn(
			() =>
				new Promise<Response>(resolve => {
					callOrder.push('fetch');
					resolveFetch = resolve;
				}),
		);

		const envelope = envelopeWith(vectors.report.relay);
		// Resolves immediately even though the relay fetch has NOT completed yet.
		const cancelled = await refusePasskeyRequest({
			requestId: 'request-1',
			envelope,
			rpId: vectors.report.rpId,
			reason: 'client_id_mismatch',
			fetchImpl,
			sealReport: refSeal,
		});
		expect(cancelled).toBe(true);
		expect(cancelPasskeyRequest).toHaveBeenCalledWith('request-1', 'client_id_mismatch', { refused: true });

		// Flush microtasks so the fire-and-forget seal + fetch starts.
		await new Promise(resolve => setImmediate(resolve));
		expect(callOrder).toEqual(['cancel', 'fetch']);
		expect(fetchImpl).toHaveBeenCalledWith(
			vectors.report.url,
			expect.objectContaining({
				method: 'POST',
				headers: { 'Content-Type': 'application/octet-stream' },
				body: new Uint8Array(Buffer.from(vectors.report.bodyHex, 'hex')),
				redirect: 'error',
			}),
		);
		resolveFetch({ ok: true } as Response);
	});

	it('fails closed without posting if sealing returns null', async () => {
		const fetchImpl = okFetch();
		const target = reportTargetFor(envelopeWith(vectors.report.relay))!;
		const ok = await postRefusalReport(target, {
			rpId: vectors.report.rpId,
			reason: 'expired',
			fetchImpl,
			sealReport: async () => null,
		});
		expect(ok).toBe(false);
		expect(fetchImpl).not.toHaveBeenCalled();
	});

	it('still cancels cleanly when there is nowhere to report or the relay fails', async () => {
		const fetchImpl = jest.fn(async () => {
			throw new Error('offline');
		});
		await refusePasskeyRequest({
			requestId: 'request-2',
			envelope: '!',
			rpId: vectors.report.rpId,
			reason: 'malformed',
			fetchImpl,
			sealReport: refSeal,
		});
		expect(fetchImpl).not.toHaveBeenCalled();
		await refusePasskeyRequest({
			requestId: 'request-3',
			envelope: envelopeWith(vectors.report.relay),
			rpId: vectors.report.rpId,
			reason: 'expired',
			fetchImpl,
			sealReport: refSeal,
		});
		expect(cancelPasskeyRequest).toHaveBeenCalledWith('request-2', 'malformed', { refused: true });
		expect(cancelPasskeyRequest).toHaveBeenCalledWith('request-3', 'expired', { refused: true });
	});

	it('disallows redirects on refusal report POSTs (H043)', async () => {
		const target = reportTargetFor(envelopeWith(vectors.report.relay))!;
		const redirectRejectFetch = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
			expect(init?.redirect).toBe('error');
			throw new TypeError('redirect disallowed');
		});
		await expect(
			postRefusalReport(target, {
				rpId: vectors.report.rpId,
				reason: 'expired',
				fetchImpl: redirectRejectFetch,
				sealReport: refSeal,
			}),
		).resolves.toBe(false);
		expect(redirectRejectFetch).toHaveBeenCalledWith(
			vectors.report.url,
			expect.objectContaining({ method: 'POST', redirect: 'error' }),
		);

		const redirectedResponseFetch = jest.fn(async () => ({ ok: true, redirected: true }) as Response);
		await expect(
			postRefusalReport(target, {
				rpId: vectors.report.rpId,
				reason: 'expired',
				fetchImpl: redirectedResponseFetch,
				sealReport: refSeal,
			}),
		).resolves.toBe(false);

		const mismatchedUrlFetch = jest.fn(
			async () => ({ ok: true, redirected: false, url: 'https://evil.example/steal' }) as Response,
		);
		await expect(
			postRefusalReport(target, {
				rpId: vectors.report.rpId,
				reason: 'expired',
				fetchImpl: mismatchedUrlFetch,
				sealReport: refSeal,
			}),
		).resolves.toBe(false);
	});

	it('uses the native no-redirect transport by default without calling global fetch', async () => {
		const target = reportTargetFor(envelopeWith(vectors.report.relay))!;
		const reason = vectors.report.reason as 'client_id_mismatch';
		const postRelayBytes = jest.fn(async () => true);
		const globalFetchSpy = jest.spyOn(globalThis, 'fetch');
		try {
			await expect(
				postRefusalReport(target, {
					rpId: vectors.report.rpId,
					reason,
					postRelayBytes,
					sealReport: refSeal,
				}),
			).resolves.toBe(true);
			expect(postRelayBytes).toHaveBeenCalledWith({
				url: vectors.report.url,
				body: new Uint8Array(Buffer.from(vectors.report.bodyHex, 'hex')),
				timeoutMs: REPORT_TIMEOUT_MS,
			});
			expect(globalFetchSpy).not.toHaveBeenCalled();

			postRelayBytes.mockResolvedValueOnce(false);
			await expect(
				postRefusalReport(target, {
					rpId: vectors.report.rpId,
					reason,
					postRelayBytes,
					sealReport: refSeal,
				}),
			).resolves.toBe(false);

			postRelayBytes.mockRejectedValueOnce(new Error('native error'));
			await expect(
				postRefusalReport(target, {
					rpId: vectors.report.rpId,
					reason,
					postRelayBytes,
					sealReport: refSeal,
				}),
			).resolves.toBe(false);
		} finally {
			globalFetchSpy.mockRestore();
		}
	});

	it('gives up on a slow relay after the short timeout', async () => {
		jest.useFakeTimers();
		const target = reportTargetFor(envelopeWith(vectors.report.relay))!;
		const fetchImpl = jest.fn(
			(_url: RequestInfo | URL, init?: RequestInit) =>
				new Promise<Response>((_resolve, reject) => {
					init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
				}),
		);
		const posted = postRefusalReport(target, {
			rpId: vectors.report.rpId,
			reason: 'expired',
			fetchImpl,
			sealReport: refSeal,
			timeoutMs: REPORT_TIMEOUT_MS,
		});
		// Let async sealReport finish before advancing the abort timer.
		await Promise.resolve();
		jest.advanceTimersByTime(REPORT_TIMEOUT_MS);
		await expect(posted).resolves.toBe(false);
		jest.useRealTimers();
	});
});
