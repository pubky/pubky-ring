import { groupGrantsByParent, sameAppGrants, sortGrantsForDisplay } from '../src/utils/grantOrder.ts';
import { getAuthorizedAppCount } from '../src/store/selectors/authorizedGrantsSelectors.ts';
import type { GrantInfo } from '../src/types/pubky.ts';
import type { RootState } from '../src/types';

const grant = (grant_id: string, client_id: string, issued_at: number): GrantInfo => ({
	grant_id,
	client_id,
	capabilities: '/pub/:rw',
	issued_at,
	expires_at: issued_at + 1000,
});

const ids = (grants: GrantInfo[]): string[] => grants.map(g => g.grant_id);

describe('sortGrantsForDisplay', () => {
	it('groups grants by client id, newest first within each client', () => {
		const grants = [
			grant('g1', 'to.pubky.ring', 10),
			grant('g2', 'locks.staging.pubky.app', 20),
			grant('g3', 'to.pubky.ring', 30),
			grant('g4', 'app.paykit.server', 5),
			grant('g5', 'locks.staging.pubky.app', 40),
		];
		const expected = ['g4', 'g5', 'g2', 'g3', 'g1'];

		expect(ids(sortGrantsForDisplay(grants))).toEqual(expected);
		expect(ids(sortGrantsForDisplay([...grants].reverse()))).toEqual(expected);
	});

	it('breaks a tie on issue time by grant id', () => {
		const grants = [grant('g2', 'a.app', 1), grant('g1', 'a.app', 1)];

		expect(ids(sortGrantsForDisplay(grants))).toEqual(['g1', 'g2']);
		expect(ids(sortGrantsForDisplay([...grants].reverse()))).toEqual(['g1', 'g2']);
	});

	it('leaves the input array in its original order', () => {
		const grants = [grant('g1', 'b.app', 1), grant('g2', 'a.app', 2)];
		const sorted = sortGrantsForDisplay(grants);

		expect(ids(sorted)).toEqual(['g2', 'g1']);
		expect(ids(grants)).toEqual(['g1', 'g2']);
	});
});

it('groups by parent ID even when two suites and a direct app share a client ID', () => {
	const parentA = { ...grant('a', 'accounts', 1), kind: 'parent' as const };
	const parentB = { ...grant('b', 'accounts', 2), kind: 'parent' as const };
	const child = (id: string, parent_id: string): GrantInfo => ({
		...grant(id, id, 1),
		kind: 'child',
		parent_id,
	});
	const legacy = grant('legacy', 'accounts', 0);
	const groups = groupGrantsByParent(
		sortGrantsForDisplay([
			child('app-two', 'a'),
			legacy,
			child('app-three', 'b'),
			parentA,
			child('orphan', 'missing'),
			parentB,
			child('app-one', 'a'),
		]),
	);
	expect(groups.map(({ grant: root, children }) => [root.grant_id, ids(children)])).toEqual([
		['b', ['app-three']],
		['a', ['app-one', 'app-two']],
		['legacy', []],
		['orphan', []],
	]);
});

describe('an app that connects again', () => {
	const app = (id: string, issued_at: number, client_id = 'shop.example', more = ''): GrantInfo => ({
		...grant(id, client_id, issued_at),
		capabilities: `/pub/pubky-dispatch/v1/apps/k3f9mq7x2bta8hncw1ygzdjr6e.json:rw${more}`,
	});
	const rows = (grants: GrantInfo[]): string[] =>
		groupGrantsByParent(sortGrantsForDisplay(grants)).map(({ grant: shown }) => shown.grant_id);
	const appCount = (grants: GrantInfo[]): number =>
		getAuthorizedAppCount(
			{ authorizedGrants: { byPubky: { user: { grants, count: grants.length } } } } as unknown as RootState,
			'user',
		);

	it('is one row, its newest grant, and counts once', () => {
		const grants = [app('old', 1), app('new', 3), app('older', 0), grant('other', 'to.other', 2)];

		expect(rows(grants)).toEqual(['new', 'other']);
		expect(appCount(grants)).toBe(2);
		expect(ids(sameAppGrants(grants, grants[0]))).toEqual(['old', 'new', 'older']);
	});

	it.each([
		['more rights', app('hidden', 1, 'shop.example', ',/pub/:rw')],
		['another client ID', app('hidden', 1, 'to.other')],
		['another app', { ...app('hidden', 1), capabilities: '/pub/pubky-dispatch/v1/apps/ybndrfg8.json:rw' }],
	])('never stands for a grant with %s', (_, hidden) => {
		const grants = [app('shown', 2), hidden];

		expect(rows(grants).sort()).toEqual(['hidden', 'shown']);
		expect(appCount(grants)).toBe(2);
	});

	it('leaves grants that name no app as they are', () => {
		const grants = [grant('a', 'to.other', 1), grant('b', 'to.other', 2)];

		expect(rows(grants)).toEqual(['b', 'a']);
		expect(ids(sameAppGrants(grants, grants[0]))).toEqual(['a']);
	});
});
