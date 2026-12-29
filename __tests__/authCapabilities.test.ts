import {
	buildApprovedCapabilities,
	coversManagementFiles,
	hasEncryptionCapabilities,
} from '../src/utils/authCapabilities.ts';
import en from '../src/i18n/locales/en.json';
import es from '../src/i18n/locales/es.json';

describe('approved auth capabilities', () => {
	it('removes encryption without removing storage access on the same scope', () => {
		const capabilities = [
			{ path: '/priv/chat/v1/', permission: 'rwe' },
			{ path: '/pub/profile/', permission: 'r' },
		];

		expect(buildApprovedCapabilities(capabilities, false)).toEqual([
			{ path: '/priv/chat/v1/', permission: 'rw' },
			{ path: '/pub/profile/', permission: 'r' },
		]);
	});

	it('omits an encryption-only scope when encryption is declined', () => {
		const capabilities = [{ path: '/priv/chat/keys/', permission: 'e' }];

		expect(buildApprovedCapabilities(capabilities, false)).toEqual([]);
	});

	it('preserves all requested actions when encryption is approved', () => {
		const capabilities = [{ path: '/priv/chat/v1/', permission: 'rwe' }];

		expect(hasEncryptionCapabilities(capabilities)).toBe(true);
		expect(buildApprovedCapabilities(capabilities, true)).toEqual(capabilities);
	});
});

describe('access to the files Ring manages a pubky with', () => {
	it.each([
		'/pub/pubky-dispatch/v1/identity.json',
		'/priv/pubky-dispatch/v1/signer-backup.json',
		'/',
		'/pub/',
		'/priv/',
		'/pub/pubky-dispatch/',
		'/pub/pubky-dispatch/v1/',
		'/priv/pubky-dispatch/',
		'/priv/pubky-dispatch/v1/',
	])('is covered by %s, to read or to write', path => {
		for (const permission of ['r', 'w', 'rw', 'rwe'])
			expect(coversManagementFiles([{ path, permission }])).toBe(true);
		// Keys alone give no access to a file.
		expect(coversManagementFiles([{ path, permission: 'e' }])).toBe(false);
	});

	it.each([
		'/pub/pubky-dispatch',
		'/pub/pubky-dispatch/v1',
		'/pub/pubky-dispatch-x/',
		'/pub/pubky-dispatch/v1/identity.json/',
		'/pub/pubky-dispatch/v1/identity',
		'/pub/pubky-dispatch/v1/apps/app.json',
		'/pub/pubky-dispatch/v1/apps/',
		'/pub/pubky.app/',
		'/priv/pubky.app/',
	])('is not covered by %s', path => {
		expect(coversManagementFiles([{ path, permission: 'rw' }])).toBe(false);
	});

	it('is covered when one of several paths covers a file', () => {
		const other = { path: '/pub/pubky.app/', permission: 'rw' };
		expect(coversManagementFiles([other, { path: '/priv/', permission: 'r' }])).toBe(true);
		expect(coversManagementFiles([other, { path: '/priv/', permission: 'e' }])).toBe(false);
	});

	it('has its warning in both languages', () => {
		expect(en.auth.managementFilesWarning).toBe(
			'This request includes the files Ring uses to manage your pubky. Approve it only if you fully trust who sent it.',
		);
		expect(es.auth.managementFilesWarning).toBe(
			'Esta solicitud incluye los archivos que Ring usa para gestionar su pubky. Apruébela solo si confía plenamente en quien la envía.',
		);
	});
});
