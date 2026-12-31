import { err, ok } from '@synonymdev/result';
import { PubkyError } from '@synonymdev/react-native-pubky';
import { isClockOffError, withClockText } from '../src/utils/clockError.ts';

jest.unmock('@synonymdev/react-native-pubky');

jest.mock('../src/i18n', () => ({
	__esModule: true,
	default: {
		t: (key: string) => key,
	},
}));

describe('clockError', () => {
	const popClockBody = 'Invalid PoP proof: PoP timestamp out of range';
	const legacy401Prefix = 'Server responded with an error: 401 Unauthorized - ';

	describe('withClockText', () => {
		it.each([
			new PubkyError(popClockBody, { kind: 'server', status: 401, operation: 'listGrants' }),
			new PubkyError(`  ${popClockBody} (skew 240s)  `, { kind: 'server', status: 401 }),
			new Error(`${legacy401Prefix}${popClockBody}`),
			new Error(`Failed to sign in: Request failed: ${legacy401Prefix}${popClockBody}`),
			new Error(`Failed to sign in: Authentication error: Request failed: ${legacy401Prefix}${popClockBody}`),
			new Error(`Failed to import session: Request failed: ${legacy401Prefix}${popClockBody}`),
			new Error(`Failed to revalidate session: Request failed: ${legacy401Prefix}${popClockBody}`),
		])('replaces homeserver PoP timestamp skew errors with the clock guidance (%p)', error => {
			const result = withClockText(err(error));
			expect(result.isErr()).toBe(true);
			if (result.isErr()) {
				expect(result.error.message).toBe('auth.dispatchPending.clock');
			}
		});

		it.each([
			new PubkyError('Invalid PoP proof: PoP grant ID mismatch', { kind: 'server', status: 401 }),
			new PubkyError('Grant has expired', { kind: 'server', status: 401 }),
			new PubkyError(`Upstream said: ${popClockBody}`, { kind: 'server', status: 401 }),
			new PubkyError(popClockBody, { kind: 'server', status: 502 }),
			new PubkyError(`${legacy401Prefix}${popClockBody}`, { kind: 'server', status: 502 }),
			new PubkyError(popClockBody, { kind: 'server', status: 403 }),
			new PubkyError(popClockBody, { kind: 'server' }),
			new PubkyError(popClockBody, { kind: 'transport', transportKind: 'timeout' }),
			new PubkyError(`${legacy401Prefix}${popClockBody}`, { kind: 'validation' }),
			new Error(popClockBody),
			new Error(
				`Failed to sign in: Request failed: Server responded with an error: 502 Bad Gateway - ${legacy401Prefix}${popClockBody}`,
			),
		])('preserves non-clock and non-401 errors untouched (%p)', error => {
			const original = err(error);
			const result = withClockText(original);
			expect(result).toBe(original);
			expect(result.isErr() && result.error).toBe(error);
		});

		it('passes successful results through untouched', () => {
			const success = ok(['grant-1']);
			expect(withClockText(success)).toBe(success);
		});
	});

	describe('isClockOffError', () => {
		it('matches typed 401 PoP timestamp skew errors and translated clock errors', () => {
			const typed = new PubkyError(popClockBody, { kind: 'server', status: 401, operation: 'listGrants' });
			expect(isClockOffError(typed)).toBe(true);

			const translated = withClockText(err(typed));
			expect(translated.isErr() && isClockOffError(translated.error)).toBe(true);
			expect(withClockText(translated)).toBe(translated);
		});

		it('matches legacy homeserver 401 PoP timestamp skew errors', () => {
			expect(
				isClockOffError(
					new Error(`Failed to import session: Request failed: ${legacy401Prefix}${popClockBody}`),
				),
			).toBe(true);
		});

		it('rejects non-401 server errors, transport errors, and untyped bare messages', () => {
			expect(isClockOffError(new PubkyError(popClockBody, { kind: 'server', status: 502 }))).toBe(false);
			expect(
				isClockOffError(new PubkyError(`${legacy401Prefix}${popClockBody}`, { kind: 'server', status: 502 })),
			).toBe(false);
			expect(
				isClockOffError(new PubkyError(popClockBody, { kind: 'transport', transportKind: 'connection' })),
			).toBe(false);
			expect(isClockOffError(new Error(popClockBody))).toBe(false);
		});
	});
});
