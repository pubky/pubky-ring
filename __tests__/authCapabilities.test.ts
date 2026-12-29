import {
	buildApprovedCapabilities,
	writesManagementFiles,
	hasEncryptionCapabilities,
} from '../src/utils/authCapabilities.ts';
import en from '../src/i18n/locales/en.json';
import es from '../src/i18n/locales/es.json';
import paths from './fixtures/passkey/management-paths.json';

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

describe('write access to the files Ring manages a pubky with', () => {
	// The lists are shared with the Swift twin's check in scripts/passkey/swift-vector-check.
	it.each(paths.covered)('is asked for by %s only with write access', path => {
		for (const permission of paths.writing) expect(writesManagementFiles([{ path, permission }])).toBe(true);
		for (const permission of paths.notWriting) expect(writesManagementFiles([{ path, permission }])).toBe(false);
	});

	it.each(paths.notCovered)('is not asked for by %s', path => {
		for (const permission of paths.writing) expect(writesManagementFiles([{ path, permission }])).toBe(false);
	});

	it.each(paths.requests)('goes by each path\u2019s own permission: $name', ({ capabilities, warns }) => {
		expect(writesManagementFiles(capabilities)).toBe(warns);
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
