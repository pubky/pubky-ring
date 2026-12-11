import type { GrantInfo } from '../types/pubky.ts';

const compareStrings = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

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

/** Keep the list's display order within each family. A missing parent leaves its child visible. */
export const groupGrantsByParent = (grants: GrantInfo[]): { grant: GrantInfo; children: GrantInfo[] }[] => {
	const families = new Map<string, GrantInfo[]>();
	for (const grant of grants) {
		if (grant.kind === 'parent') families.set(grant.grant_id, []);
	}
	const roots: GrantInfo[] = [];
	for (const grant of grants) {
		const siblings = grant.kind === 'child' && grant.parent_id ? families.get(grant.parent_id) : undefined;
		if (siblings) siblings.push(grant);
		else roots.push(grant);
	}
	return roots.map(grant => ({ grant, children: families.get(grant.grant_id) ?? [] }));
};
