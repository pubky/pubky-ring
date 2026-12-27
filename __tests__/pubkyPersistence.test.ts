import { initialState } from '../src/store/shapes/pubky';
import { sanitizePubkySessions } from '../src/store/transforms/pubkyPersistence';
import { EBackupPreference, PubkyState } from '../src/types/pubky';

describe('pubky persistence', () => {
	it('keeps a pending migration link in memory without writing its key to storage', () => {
		const deepLink = JSON.stringify({ action: 'migrate', key: 'test-migration-key' });
		const state = { ...initialState, deepLink };

		const persisted = sanitizePubkySessions(state);

		expect(persisted.deepLink).toBe('');
		expect(JSON.stringify(persisted)).not.toContain('test-migration-key');
		expect(state.deepLink).toBe(deepLink);
	});

	it('persists session metadata without bearer secrets', () => {
		const state = {
			deepLink: '',
			processing: {},
			pubkys: {
				pubkyOne: {
					name: 'Alice',
					homeserver: 'https://homeserver.example',
					signedUp: true,
					signupToken: '',
					image: '',
					sessions: [
						{
							id: 'session-id',
							grant_id: 'grant-id',
							pubky: 'pubkyOne',
							capabilities: ['/'],
							session_secret: 'pubkyOne:bearer-cookie',
							created_at: 123,
						},
					],
					backupPreference: EBackupPreference.encryptedFile,
					isBackedUp: true,
					dispatchRevoking: ['shop.example'],
					dispatchRevokedApps: [{ clientId: 'shop.example', grantIds: ['own'] }],
				},
			},
		};

		expect(sanitizePubkySessions(state as unknown as PubkyState)).toEqual({
			deepLink: '',
			processing: {},
			pubkys: {
				pubkyOne: {
					name: 'Alice',
					homeserver: 'https://homeserver.example',
					signedUp: true,
					signupToken: '',
					image: '',
					sessions: [
						{
							id: 'session-id',
							grant_id: 'grant-id',
							capabilities: ['/'],
							created_at: 123,
						},
					],
					backupPreference: EBackupPreference.encryptedFile,
					isBackedUp: true,
					dispatchRevoking: ['shop.example'],
					dispatchRevokedApps: [{ clientId: 'shop.example', grantIds: ['own'] }],
				},
			},
		});
	});

	it('drops legacy sessions that cannot be matched to a keychain secret', () => {
		const state = {
			deepLink: '',
			processing: {},
			pubkys: {
				pubkyOne: {
					name: 'Alice',
					homeserver: 'https://homeserver.example',
					signedUp: true,
					signupToken: '',
					image: '',
					sessions: [
						{
							pubky: 'pubkyOne',
							capabilities: ['/'],
							session_secret: 'pubkyOne:bearer-cookie',
							created_at: 123,
						},
					],
					backupPreference: EBackupPreference.encryptedFile,
					isBackedUp: true,
				},
			},
		};

		expect(sanitizePubkySessions(state as unknown as PubkyState).pubkys.pubkyOne.sessions).toEqual([]);
	});

	it('drops sessions that cannot be matched to an exact local grant', () => {
		const state = {
			deepLink: '',
			processing: {},
			pubkys: {
				pubkyOne: {
					name: 'Alice',
					homeserver: 'https://homeserver.example',
					signedUp: true,
					signupToken: '',
					image: '',
					sessions: [
						{
							id: 'session-id',
							capabilities: ['/:rw'],
							created_at: 123,
						},
					],
					backupPreference: EBackupPreference.encryptedFile,
					isBackedUp: true,
				},
			},
		};

		expect(sanitizePubkySessions(state as unknown as PubkyState).pubkys.pubkyOne.sessions).toEqual([]);
	});
});
