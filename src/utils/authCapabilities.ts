export interface AuthCapability {
	path: string;
	permission: string;
}

export const ENCRYPTION_ACTION = 'e';

export const hasEncryptionCapabilities = (capabilities: AuthCapability[]): boolean =>
	capabilities.some(capability => capability.permission.includes(ENCRYPTION_ACTION));

// Declining encryption preserves read/write access and omits scopes with no remaining actions.
export const buildApprovedCapabilities = (
	capabilities: AuthCapability[],
	encryptionApproved: boolean,
): AuthCapability[] =>
	capabilities
		.map(capability => ({
			...capability,
			permission: encryptionApproved
				? capability.permission
				: capability.permission.replaceAll(ENCRYPTION_ACTION, ''),
		}))
		.filter(capability => capability.permission.length > 0);

// The files at the Homeserver that Ring manages a pubky with.
const MANAGEMENT_FILES = [
	'/pub/pubky-dispatch/v1/identity.json',
	'/priv/pubky-dispatch/v1/signer-backup.json',
];

// Whether one of them asks to write one of these files. Reading them, or getting keys, doesn't count. A path that
// ends in `/` is a folder and covers what is in it, any other one only the file it names.
export const writesManagementFiles = (capabilities: AuthCapability[]): boolean =>
	capabilities.some(
		({ path, permission }) =>
			permission.includes('w') &&
			MANAGEMENT_FILES.some(file => file === path || (path.endsWith('/') && file.startsWith(path))),
	);
