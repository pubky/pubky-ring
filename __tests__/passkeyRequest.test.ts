import { err, ok } from '@synonymdev/result';
import { parseDeepLink } from '@synonymdev/react-native-pubky';
import { base64UrlEncode, encodeEnvelope } from '../src/passkey/envelope';
import { createNonceCache } from '../src/passkey/nonceCache';
import {
	approvePasskeyRequest,
	PasskeyRequestRejection,
	preparePasskeyRequest,
} from '../src/passkey/request';
import { performAuth } from '../src/utils/pubky';
import { DeviceAuthError } from '../src/utils/deviceAuth';
import { completePasskeyRequest } from '../src/passkey/native';

const PUBKY = 'o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo';
const OTHER_PUBKY = 'qdw49yskax4cd33s85ojn45qom1hb7unn77d1eou3shnnjd95phy';
const CPK = 'qdw49yskax4cd33s85ojn45qom1hb7unn77d1eou3shnnjd95phy';
const EPK = 'kN-sSW2BOQClhwV8qF4DVOq9xrQHJvhvF-zU_W-KbTQ';
const RELAY = 'https://httprelay.staging.pubky.app/inbox';
const RP_ID = 'attacker.example';
const EXP = 1893456000;
const NOW = EXP - 60;

jest.mock('react-native-mmkv', () => ({
	createMMKV: jest.fn(),
}));

jest.mock('@synonymdev/react-native-pubky', () => ({
	parseDeepLink: jest.fn(),
}));

jest.mock('../src/utils/pubky', () => ({
	performAuth: jest.fn(),
}));

jest.mock('../src/utils/deviceAuth', () => ({
	DeviceAuthError: class MockDeviceAuthError extends Error {
		code: string;
		constructor(code: string) {
			super(code);
			this.code = code;
		}
	},
}));

jest.mock('../src/utils/authorizedGrants', () => ({
	syncAuthorizedGrantsAfterAuth: jest.fn(() => Promise.resolve()),
}));

jest.mock('../src/utils/store-helpers', () => ({
	getStore: jest.fn(() => ({
		pubky: { pubkys: { [PUBKY]: { signedUp: true, name: 'Alice' } } },
		settings: { requireDeviceAuth: true },
	})),
	getAuthorizedGrantCountFromStore: jest.fn(() => 0),
}));

jest.mock('../src/store/selectors/pubkySelectors', () => ({
	getAuthorizablePubkys: jest.fn(() => ({ [PUBKY]: { signedUp: true, name: 'Alice' } })),
}));

jest.mock('../src/store/selectors/settingsSelectors', () => ({
	getRequireDeviceAuth: jest.fn(() => true),
}));

jest.mock('../src/passkey/native', () => ({
	completePasskeyRequest: jest.fn(() => Promise.resolve(true)),
}));

const mockParseDeepLink = parseDeepLink as jest.Mock;
const mockPerformAuth = performAuth as jest.Mock;
const mockComplete = completePasskeyRequest as jest.Mock;

const makeCache = () => {
	const store = new Map<string, string>();
	return createNonceCache(
		{ getString: key => store.get(key), set: (key, value) => store.set(key, value) },
		() => NOW,
	);
};

const makeEnvelope64 = (url: string, nonceByte = 3): string =>
	base64UrlEncode(encodeEnvelope({ exp: EXP, nonce: new Uint8Array(16).fill(nonceByte), url }));

const matchingRustDetails = (overrides: Record<string, unknown> = {}) => ({
	kind: 'signin_grant',
	relay: RELAY,
	client_id: RP_ID,
	client_public_key: CPK,
	approval_format: 'signed_approval_v1',
	ephemeral_public_key: EPK,
	capabilities: [{ path: '/pub/pubky.app/', permission: 'rw' }],
	...overrides,
});

describe('passkey request preparation and approval (H2 invariants)', () => {
	beforeEach(() => {
		jest.clearAllMocks();
	});

	it('passes the exact validated envelope.url to parseDeepLink and performAuth without re-decoding', async () => {
		// Reproduced H2 double-encoding attack vector: previously parseInput decoded %2526cid%253Dpubky.app
		// into &cid=pubky.app and handed that decoded URL to performAuth while policy saw cid=attacker.example.
		const url =
			`pubkyauth://signin_grant?x=%2526cid%253Dpubky.app&caps=%2Fpub%2Fpubky.app%2F%3Arw` +
			`&relay=${encodeURIComponent(RELAY)}&cid=${RP_ID}&cpk=${CPK}&af=v1&epk=${EPK}`;
		mockParseDeepLink.mockResolvedValue(ok(matchingRustDetails()));
		mockPerformAuth.mockImplementation(async ({ onDeviceAuthResult }: { onDeviceAuthResult?: (v: boolean) => void }) => {
			onDeviceAuthResult?.(true);
			return ok('success');
		});

		const cache = makeCache();
		const prepared = await preparePasskeyRequest(
			{
				requestId: 'req-1',
				rpId: RP_ID,
				originHost: RP_ID,
				envelope: makeEnvelope64(url),
				pubky: PUBKY,
			},
			{ nowSeconds: NOW, cache },
		);

		expect(prepared.isOk()).toBe(true);
		if (!prepared.isOk()) return;
		expect(mockParseDeepLink).toHaveBeenCalledTimes(1);
		expect(mockParseDeepLink).toHaveBeenCalledWith(url);
		expect(prepared.value.payload.authUrl).toBe(url);

		const approved = await approvePasskeyRequest({
			request: prepared.value,
			dispatch: jest.fn(),
			approvedCapabilities: '/pub/pubky.app/:rw',
			cache,
		});
		expect(approved.isOk()).toBe(true);
		expect(mockPerformAuth).toHaveBeenCalledTimes(1);
		expect(mockPerformAuth.mock.calls[0][0].authUrl).toBe(url);
		expect(mockComplete).toHaveBeenCalledWith({
			requestId: 'req-1',
			pubky: PUBKY,
			userVerified: true,
		});
	});

	it('refuses repeated cid before ever invoking parseDeepLink', async () => {
		const url =
			`pubkyauth://signin_grant?cid=pubky.app&caps=%2Fpub%2Fpubky.app%2F%3Arw` +
			`&relay=${encodeURIComponent(RELAY)}&cid=${RP_ID}&cpk=${CPK}&af=v1&epk=${EPK}`;

		const res = await preparePasskeyRequest(
			{
				requestId: 'req-2',
				rpId: RP_ID,
				originHost: RP_ID,
				envelope: makeEnvelope64(url),
				pubky: PUBKY,
			},
			{ nowSeconds: NOW, cache: makeCache() },
		);

		expect(res.isErr()).toBe(true);
		if (res.isErr()) {
			expect(res.error).toBeInstanceOf(PasskeyRequestRejection);
			expect((res.error as PasskeyRequestRejection).code).toBe('malformed');
		}
		expect(mockParseDeepLink).not.toHaveBeenCalled();
	});

	it('refuses host-less and disallowed relay URLs before invoking parseDeepLink (H049/H044)', async () => {
		for (const badRelay of ['https://:443', 'https://:443/inbox', 'https://127.0.0.1/inbox', 'https://localhost/inbox']) {
			const url =
				`pubkyauth://signin_grant?caps=%2Fpub%2Fpubky.app%2F%3Arw` +
				`&relay=${encodeURIComponent(badRelay)}&cid=${RP_ID}&cpk=${CPK}&af=v1&epk=${EPK}`;
			const res = await preparePasskeyRequest(
				{
					requestId: 'req-relay',
					rpId: RP_ID,
					originHost: RP_ID,
					envelope: makeEnvelope64(url),
					pubky: PUBKY,
				},
				{ nowSeconds: NOW, cache: makeCache() },
			);
			expect(res.isErr()).toBe(true);
			if (res.isErr()) {
				expect(res.error).toBeInstanceOf(PasskeyRequestRejection);
				expect((res.error as PasskeyRequestRejection).code).toBe('insecure_relay');
			}
		}
		expect(mockParseDeepLink).not.toHaveBeenCalled();
	});

	it('refuses if Rust parseDeepLink disagrees with validated client_id, relay, cpk, epk, or approval_format', async () => {
		const url =
			`pubkyauth://signin_grant?caps=%2Fpub%2Fpubky.app%2F%3Arw` +
			`&relay=${encodeURIComponent(RELAY)}&cid=${RP_ID}&cpk=${CPK}&af=v1&epk=${EPK}`;

		for (const badDetails of [
			matchingRustDetails({ client_id: 'pubky.app' }),
			matchingRustDetails({ relay: 'https://evil.example/inbox' }),
			matchingRustDetails({ relay: 'https://:443' }),
			matchingRustDetails({ relay: 'https://127.0.0.1/inbox' }),
			matchingRustDetails({ relay: 'https://localhost/inbox' }),
			matchingRustDetails({ client_public_key: PUBKY }),
			matchingRustDetails({ ephemeral_public_key: 'different-epk' }),
			matchingRustDetails({ approval_format: 'bare_grant' }),
			matchingRustDetails({ kind: 'signin' }),
			matchingRustDetails({ secret: 'leaked' }),
		]) {
			mockParseDeepLink.mockResolvedValueOnce(ok(badDetails));
			const res = await preparePasskeyRequest(
				{
					requestId: 'req-3',
					rpId: RP_ID,
					originHost: RP_ID,
					envelope: makeEnvelope64(url),
					pubky: PUBKY,
				},
				{ nowSeconds: NOW, cache: makeCache() },
			);
			expect(res.isErr()).toBe(true);
			if (res.isErr()) {
				expect((res.error as PasskeyRequestRejection).code).toBe('invalid_link');
			}
		}
	});

	it('refuses with unknown_pubky if Ring does not hold spk', async () => {
		const url =
			`pubkyauth://signin_grant?caps=%2Fpub%2Fpubky.app%2F%3Arw` +
			`&relay=${encodeURIComponent(RELAY)}&cid=${RP_ID}&cpk=${CPK}&af=v1&epk=${EPK}&spk=${OTHER_PUBKY}`;

		const res = await preparePasskeyRequest(
			{
				requestId: 'req-4',
				rpId: RP_ID,
				originHost: RP_ID,
				envelope: makeEnvelope64(url),
				pubky: PUBKY,
			},
			{ nowSeconds: NOW, cache: makeCache() },
		);

		expect(res.isErr()).toBe(true);
		if (res.isErr()) {
			expect((res.error as PasskeyRequestRejection).code).toBe('unknown_pubky');
		}
		expect(mockParseDeepLink).not.toHaveBeenCalled();
	});

	it('refuses with expected_signer_mismatch if Ring holds spk but a different pubky was selected', async () => {
		const { getAuthorizablePubkys } = jest.requireMock('../src/store/selectors/pubkySelectors');
		getAuthorizablePubkys.mockReturnValueOnce({
			[PUBKY]: { signedUp: true, name: 'Alice' },
			[OTHER_PUBKY]: { signedUp: true, name: 'Bob' },
		});
		const url =
			`pubkyauth://signin_grant?caps=%2Fpub%2Fpubky.app%2F%3Arw` +
			`&relay=${encodeURIComponent(RELAY)}&cid=${RP_ID}&cpk=${CPK}&af=v1&epk=${EPK}&spk=${OTHER_PUBKY}`;

		const res = await preparePasskeyRequest(
			{
				requestId: 'req-4b',
				rpId: RP_ID,
				originHost: RP_ID,
				envelope: makeEnvelope64(url),
				pubky: PUBKY,
			},
			{ nowSeconds: NOW, cache: makeCache() },
		);

		expect(res.isErr()).toBe(true);
		if (res.isErr()) {
			expect((res.error as PasskeyRequestRejection).code).toBe('expected_signer_mismatch');
		}
		expect(mockParseDeepLink).not.toHaveBeenCalled();
	});

	it('allows the request when spk matches the selected pubky', async () => {
		const url =
			`pubkyauth://signin_grant?caps=%2Fpub%2Fpubky.app%2F%3Arw` +
			`&relay=${encodeURIComponent(RELAY)}&cid=${RP_ID}&cpk=${CPK}&af=v1&epk=${EPK}&spk=${PUBKY}`;
		mockParseDeepLink.mockResolvedValueOnce(ok(matchingRustDetails()));

		const res = await preparePasskeyRequest(
			{
				requestId: 'req-4c',
				rpId: RP_ID,
				originHost: RP_ID,
				envelope: makeEnvelope64(url),
				pubky: PUBKY,
			},
			{ nowSeconds: NOW, cache: makeCache() },
		);

		expect(res.isOk()).toBe(true);
		if (res.isOk()) {
			expect(res.value.pubky).toBe(PUBKY);
			expect(res.value.storeKey).toBe(PUBKY);
			expect(res.value.payload.authUrl).toBe(url);
		}
	});

	it('refuses if Rust parseDeepLink returns an error', async () => {
		const url =
			`pubkyauth://signin_grant?caps=invalid-caps` +
			`&relay=${encodeURIComponent(RELAY)}&cid=${RP_ID}&cpk=${CPK}&af=v1&epk=${EPK}`;
		mockParseDeepLink.mockResolvedValueOnce(err(new Error('invalid capabilities')));

		const res = await preparePasskeyRequest(
			{
				requestId: 'req-5',
				rpId: RP_ID,
				originHost: RP_ID,
				envelope: makeEnvelope64(url),
				pubky: PUBKY,
			},
			{ nowSeconds: NOW, cache: makeCache() },
		);

		expect(res.isErr()).toBe(true);
		if (res.isErr()) {
			expect((res.error as PasskeyRequestRejection).code).toBe('invalid_link');
		}
	});

	it('derives UV from the actual device-auth result rather than the setting (L1)', async () => {
		const url =
			`pubkyauth://signin_grant?caps=%2Fpub%2Fpubky.app%2F%3Arw` +
			`&relay=${encodeURIComponent(RELAY)}&cid=${RP_ID}&cpk=${CPK}&af=v1&epk=${EPK}`;
		mockParseDeepLink.mockResolvedValueOnce(ok(matchingRustDetails()));
		mockPerformAuth.mockImplementationOnce(async ({ onDeviceAuthResult }: { onDeviceAuthResult?: (v: boolean) => void }) => {
			onDeviceAuthResult?.(false);
			return ok('success');
		});

		const cache = makeCache();
		const prepared = await preparePasskeyRequest(
			{
				requestId: 'req-uv',
				rpId: RP_ID,
				originHost: RP_ID,
				envelope: makeEnvelope64(url, 11),
				pubky: PUBKY,
			},
			{ nowSeconds: NOW, cache },
		);
		expect(prepared.isOk()).toBe(true);
		if (!prepared.isOk()) return;

		const approved = await approvePasskeyRequest({
			request: prepared.value,
			dispatch: jest.fn(),
			cache,
		});
		expect(approved.isOk()).toBe(true);
		expect(mockComplete).toHaveBeenCalledWith({
			requestId: 'req-uv',
			pubky: PUBKY,
			userVerified: false,
		});
	});

	it('rejects oversized or wrong-prefix base64 envelopes before decoding (L2)', async () => {
		const resBadPrefix = await preparePasskeyRequest(
			{
				requestId: 'req-l2a',
				rpId: RP_ID,
				originHost: RP_ID,
				envelope: 'A'.repeat(100),
				pubky: PUBKY,
			},
			{ nowSeconds: NOW, cache: makeCache() },
		);
		expect(resBadPrefix.isErr()).toBe(true);
		if (resBadPrefix.isErr()) {
			expect((resBadPrefix.error as PasskeyRequestRejection).code).toBe('malformed');
		}

		const resTooLarge = await preparePasskeyRequest(
			{
				requestId: 'req-l2b',
				rpId: RP_ID,
				originHost: RP_ID,
				envelope: `UEtZV0Ex${'A'.repeat(6000)}`,
				pubky: PUBKY,
			},
			{ nowSeconds: NOW, cache: makeCache() },
		);
		expect(resTooLarge.isErr()).toBe(true);
		if (resTooLarge.isErr()) {
			expect((resTooLarge.error as PasskeyRequestRejection).code).toBe('malformed');
		}
	});

	it('atomically consumes the nonce before signing so concurrent approvals cannot double-sign (L3, L4)', async () => {
		const url =
			`pubkyauth://signin_grant?caps=%2Fpub%2Fpubky.app%2F%3Arw` +
			`&relay=${encodeURIComponent(RELAY)}&cid=${RP_ID}&cpk=${CPK}&af=v1&epk=${EPK}`;
		mockParseDeepLink.mockResolvedValueOnce(ok(matchingRustDetails()));
		let releaseFirst!: () => void;
		mockPerformAuth.mockImplementationOnce(
			({ onDeviceAuthResult }: { onDeviceAuthResult?: (v: boolean) => void }) =>
				new Promise(resolve => {
					releaseFirst = () => {
						onDeviceAuthResult?.(true);
						resolve(ok('success'));
					};
				}),
		);

		const cache = makeCache();
		const prepared = await preparePasskeyRequest(
			{
				requestId: 'req-race',
				rpId: RP_ID,
				originHost: RP_ID,
				envelope: makeEnvelope64(url, 12),
				pubky: PUBKY,
			},
			{ nowSeconds: NOW, cache },
		);
		expect(prepared.isOk()).toBe(true);
		if (!prepared.isOk()) return;

		const first = approvePasskeyRequest({ request: prepared.value, dispatch: jest.fn(), cache });
		const second = await approvePasskeyRequest({ request: prepared.value, dispatch: jest.fn(), cache });

		expect(second.isErr()).toBe(true);
		if (second.isErr()) {
			expect(second.error).toBeInstanceOf(PasskeyRequestRejection);
			expect((second.error as PasskeyRequestRejection).code).toBe('replayed');
		}
		expect(mockPerformAuth).toHaveBeenCalledTimes(1);

		releaseFirst();
		await expect(first).resolves.toMatchObject({ value: 'success' });
	});

	it('releases the nonce only if device auth is cancelled strictly before signing (L3)', async () => {
		const url =
			`pubkyauth://signin_grant?caps=%2Fpub%2Fpubky.app%2F%3Arw` +
			`&relay=${encodeURIComponent(RELAY)}&cid=${RP_ID}&cpk=${CPK}&af=v1&epk=${EPK}`;
		mockParseDeepLink.mockResolvedValueOnce(ok(matchingRustDetails()));

		const cache = makeCache();
		const prepared = await preparePasskeyRequest(
			{
				requestId: 'req-cancel',
				rpId: RP_ID,
				originHost: RP_ID,
				envelope: makeEnvelope64(url, 13),
				pubky: PUBKY,
			},
			{ nowSeconds: NOW, cache },
		);
		expect(prepared.isOk()).toBe(true);
		if (!prepared.isOk()) return;

		// Cancelled during device auth (before onDeviceAuthResult) -> nonce released, retry works.
		mockPerformAuth.mockResolvedValueOnce(err(new DeviceAuthError('cancelled')));
		const cancelled = await approvePasskeyRequest({ request: prepared.value, dispatch: jest.fn(), cache });
		expect(cancelled.isErr()).toBe(true);
		expect(cache.has(prepared.value.envelope.nonce)).toBe(false);

		// Cancelled AFTER device auth completed -> nonce stays consumed.
		mockPerformAuth.mockImplementationOnce(async ({ onDeviceAuthResult }: { onDeviceAuthResult?: (v: boolean) => void }) => {
			onDeviceAuthResult?.(true);
			return err(new DeviceAuthError('cancelled'));
		});
		const abortedAfterAuth = await approvePasskeyRequest({
			request: prepared.value,
			dispatch: jest.fn(),
			cache,
		});
		expect(abortedAfterAuth.isErr()).toBe(true);
		expect(cache.has(prepared.value.envelope.nonce)).toBe(true);
	});

	it('refuses approval if the envelope expires while the consent sheet is open (H050)', async () => {
		const url =
			`pubkyauth://signin_grant?caps=%2Fpub%2Fpubky.app%2F%3Arw` +
			`&relay=${encodeURIComponent(RELAY)}&cid=${RP_ID}&cpk=${CPK}&af=v1&epk=${EPK}`;
		mockParseDeepLink.mockResolvedValueOnce(ok(matchingRustDetails()));

		const cache = makeCache();
		const prepared = await preparePasskeyRequest(
			{
				requestId: 'req-exp-1',
				rpId: RP_ID,
				originHost: RP_ID,
				envelope: makeEnvelope64(url, 14),
				pubky: PUBKY,
			},
			{ nowSeconds: NOW, cache },
		);
		expect(prepared.isOk()).toBe(true);
		if (!prepared.isOk()) return;

		// Past exp + ENVELOPE_CLOCK_SKEW_SECONDS (30s) at approve time -> refused without signing.
		const expiredRes = await approvePasskeyRequest({
			request: prepared.value,
			dispatch: jest.fn(),
			cache,
			nowSeconds: EXP + 31,
		});
		expect(expiredRes.isErr()).toBe(true);
		if (expiredRes.isErr()) {
			expect(expiredRes.error).toBeInstanceOf(PasskeyRequestRejection);
			expect((expiredRes.error as PasskeyRequestRejection).code).toBe('expired');
		}
		expect(mockPerformAuth).not.toHaveBeenCalled();
		expect(mockComplete).not.toHaveBeenCalled();
		expect(cache.has(prepared.value.envelope.nonce)).toBe(false);

		// At the exact clock-skew boundary (exp + 30s) it is still allowed.
		mockPerformAuth.mockResolvedValueOnce(ok('success'));
		const atBoundaryRes = await approvePasskeyRequest({
			request: prepared.value,
			dispatch: jest.fn(),
			cache,
			nowSeconds: EXP + 30,
		});
		expect(atBoundaryRes.isOk()).toBe(true);
		expect(mockPerformAuth).toHaveBeenCalledTimes(1);
	});

	it('refuses signing via beforeSign if the envelope expires during device authentication (H050)', async () => {
		const url =
			`pubkyauth://signin_grant?caps=%2Fpub%2Fpubky.app%2F%3Arw` +
			`&relay=${encodeURIComponent(RELAY)}&cid=${RP_ID}&cpk=${CPK}&af=v1&epk=${EPK}`;
		mockParseDeepLink.mockResolvedValueOnce(ok(matchingRustDetails()));

		const cache = makeCache();
		const prepared = await preparePasskeyRequest(
			{
				requestId: 'req-exp-2',
				rpId: RP_ID,
				originHost: RP_ID,
				envelope: makeEnvelope64(url, 15),
				pubky: PUBKY,
			},
			{ nowSeconds: NOW, cache },
		);
		expect(prepared.isOk()).toBe(true);
		if (!prepared.isOk()) return;

		let currentTime = EXP + 25;
		mockPerformAuth.mockImplementationOnce(
			async ({
				onDeviceAuthResult,
				beforeSign,
			}: {
				onDeviceAuthResult?: (v: boolean) => void;
				beforeSign?: () => ReturnType<typeof ok> | ReturnType<typeof err>;
			}) => {
				onDeviceAuthResult?.(true);
				// Simulate a slow biometric prompt pushing wall-clock past exp + 30s.
				currentTime = EXP + 35;
				const precheck = beforeSign?.();
				if (precheck?.isErr()) {
					return precheck;
				}
				return ok('success');
			},
		);

		const res = await approvePasskeyRequest({
			request: prepared.value,
			dispatch: jest.fn(),
			cache,
			nowSeconds: () => currentTime,
		});
		expect(res.isErr()).toBe(true);
		if (res.isErr()) {
			expect(res.error).toBeInstanceOf(PasskeyRequestRejection);
			expect((res.error as PasskeyRequestRejection).code).toBe('expired');
		}
		expect(mockComplete).not.toHaveBeenCalled();
	});
});
