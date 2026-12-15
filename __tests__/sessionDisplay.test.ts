import {
	escapeGrantText,
	formatGrantTimestamp,
	getGrantCapabilities,
	getGrantExpiryLabel,
	getGrantListSubtitle,
	getGrantSubtitle,
	getPermissionLabel,
	parseGrantPermission,
} from '../src/utils/sessionDisplay';
import type { TFunction } from 'i18next';

const t = ((key: string, options?: { count?: number; date?: string }) => {
	const translations: Record<string, string> = {
		'activeSession.noPermissions': 'No permissions',
		'activeSession.permissionCount': `${options?.count} permission${options?.count === 1 ? '' : 's'}`,
		'grants.neverExpires': 'Never expires',
		'grants.expires': `Expires ${options?.date ?? ''}`,
	};

	return translations[key] ?? key;
}) as TFunction;

describe('sessionDisplay', () => {
	it('escapes grant formatting controls and literal backslashes while preserving printable Unicode', () => {
		expect(escapeGrantText('Árbol/مثال.例')).toBe('Árbol/مثال.例');
		expect(escapeGrantText('a\r\n\t\u0085\u2028\u2029b')).toBe(
			'a\\u{D}\\u{A}\\u{9}\\u{85}\\u{2028}\\u{2029}b',
		);
		expect(escapeGrantText('\u061c\u200f\u202e\u2066\u2069')).toBe(
			'\\u{61C}\\u{200F}\\u{202E}\\u{2066}\\u{2069}',
		);
		expect(escapeGrantText('\\u{202E}')).toBe('\\\\u{202E}');
	});

	it('keeps file and directory scopes distinct', () => {
		expect(getPermissionLabel('/pub/example')).toBe('/pub/example');
		expect(getPermissionLabel('/pub/example:r')).toBe('/pub/example');
		expect(getPermissionLabel('/pub/example/:rw')).toBe('/pub/example/');
		expect(getPermissionLabel('/priv/example.app/:rwe')).toBe('/priv/example.app/');
		expect(getPermissionLabel('/')).toBe('/');
	});

	it.each([
		['/pub/example/:r', '/pub/example/', ['read']],
		['/pub/example/:w', '/pub/example/', ['write']],
		['/pub/example/:rw', '/pub/example/', ['read', 'write']],
		['/priv/example.app/:rwe', '/priv/example.app/', ['read', 'write', 'encrypt']],
		['/priv/example.app/:re', '/priv/example.app/', ['read', 'encrypt']],
		['/priv/example.app/:we', '/priv/example.app/', ['write', 'encrypt']],
		['/priv/example.app/:e', '/priv/example.app/', ['encrypt']],
		['/priv/example.app/file.json:re', '/priv/example.app/file.json', ['read', 'encrypt']],
		['/:e', '/', ['encrypt']],
	])('parses %s into its scope and actions', (capability, path, actions) => {
		expect(parseGrantPermission(capability)).toEqual({ path, actions });
	});

	it('formats grant metadata for the authorized app UI', () => {
		const grant = {
			grant_id: 'grant-id',
			client_id: 'example.app',
			capabilities: '/pub/example/:rw, /pub/files/:r',
			issued_at: 1_700_000_000,
			expires_at: 1_800_000_000,
		};

		expect(getGrantCapabilities(grant)).toEqual(['/pub/example/:rw', '/pub/files/:r']);
		expect(getGrantSubtitle(t, grant)).toBe('2 permissions');
		expect(getGrantListSubtitle(t, grant)).toBe('2 permissions');
		expect(getGrantListSubtitle(t, { ...grant, kind: 'parent' })).toBe('grants.appSuite');
		expect(getGrantListSubtitle(t, { ...grant, kind: 'child' })).toBe(grant.capabilities);
		expect(getGrantListSubtitle(t, { ...grant, kind: 'child', capabilities: '' })).toBe('No permissions');
		expect(formatGrantTimestamp(grant.issued_at)).not.toBe('');
	});

	it('describes grants without an expiry date as non-expiring', () => {
		expect(getGrantExpiryLabel(t, 0)).toBe('Never expires');
		expect(getGrantExpiryLabel(t, 1_800_000_000)).not.toContain('1970');
	});
});
