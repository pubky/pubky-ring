import type { GrantInfo } from '../types/pubky.ts';

const compareStrings = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const PAYKIT_ONLY = 'paykit:';

/**
 * The row of an app this device approved for Paykit that the Homeserver doesn't list: it never used
 * its approval, its sign-in ended, or only its Homeserver access could be revoked yet.
 */
export const paykitOnlyGrant = (clientId: string): GrantInfo => ({
	grant_id: `${PAYKIT_ONLY}${clientId}`,
	client_id: clientId,
	capabilities: '',
	issued_at: 0,
	expires_at: 0,
});
export const isPaykitOnly = (grant: GrantInfo): boolean => grant.grant_id.startsWith(PAYKIT_ONLY);

/**
 * Display order for the authorized apps list. The homeserver returns grants in
 * no defined order, so grants are grouped by client id in a fixed, case-sensitive
 * order, newest first within each client, with the grant id as the final
 * tie-break so the order is the same on every refresh. Returns a new array.
 */
export const sortGrantsForDisplay = (grants: GrantInfo[]): GrantInfo[] =>
	[...grants].sort(
		(a, b) =>
			compareStrings(a.client_id, b.client_id) ||
			b.issued_at - a.issued_at ||
			compareStrings(a.grant_id, b.grant_id),
	);

// The path of an app's own record at its Dispatch, which names the app.
const APP_RECORD = /(?:^|,)\/pub\/pubky-dispatch\/v1\/apps\/(\w+)\.json:/;

/**
 * The client ID of the app with the App ID `appId` at its Dispatch, in z-base-32. Clients choose the paths
 * they ask for, so it is the first one that was granted to write the app's record. When that grant has
 * expired it is the next one, as for native, which then takes the app's access when that one is revoked.
 */
export const dispatchAppOwner = (grants: GrantInfo[], appId: string): string | undefined =>
	grants
		.filter(grant => grant.capabilities.split(',').includes(`/pub/pubky-dispatch/v1/apps/${appId}.json:rw`))
		.sort((a, b) => a.issued_at - b.issued_at)[0]?.client_id;

/** The App IDs of the apps that the `grants` tell the client ID of, by `dispatchAppOwner`. */
export const grantedDispatchApps = (grants: GrantInfo[]): string[] =>
	grants
		.flatMap(grant => grant.capabilities.split(','))
		.flatMap(capability => APP_RECORD.exec(capability)?.[1] ?? []);

export const isDirect = (grant: GrantInfo): boolean => (grant.kind ?? 'direct') === 'direct';

/**
 * The grants one row of the list stands for: an app that connects again gets a new grant beside its
 * old one. They have the same client ID and the same rights, so a row never stands for more access
 * than it shows.
 */
export const sameAppGrants = (grants: GrantInfo[], grant: GrantInfo): GrantInfo[] =>
	isDirect(grant) && APP_RECORD.test(grant.capabilities)
		? grants.filter(
				other =>
					isDirect(other) &&
					other.client_id === grant.client_id &&
					other.capabilities === grant.capabilities,
			)
		: [grant];

/** The grants that have no row of their own: the first of their app stands for them. */
export const repeatedGrants = (grants: GrantInfo[]): GrantInfo[] =>
	grants.filter(grant => sameAppGrants(grants, grant)[0] !== grant);

/**
 * Keep the list's display order within each family. A missing parent leaves its child visible. An app
 * that connected more than once has one row, its first grant in that order.
 */
export const groupGrantsByParent = (grants: GrantInfo[]): { grant: GrantInfo; children: GrantInfo[] }[] => {
	const repeated = new Set(repeatedGrants(grants));
	const families = new Map<string, GrantInfo[]>();
	for (const grant of grants) {
		if (grant.kind === 'parent') families.set(grant.grant_id, []);
	}
	const roots: GrantInfo[] = [];
	for (const grant of grants) {
		const siblings = grant.kind === 'child' && grant.parent_id ? families.get(grant.parent_id) : undefined;
		if (siblings) siblings.push(grant);
		else if (!repeated.has(grant)) roots.push(grant);
	}
	return roots.map(grant => ({ grant, children: families.get(grant.grant_id) ?? [] }));
};
