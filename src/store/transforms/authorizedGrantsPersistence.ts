import type { AuthorizedGrantsEntry, AuthorizedGrantsState } from '../slices/authorizedGrantsSlice.ts';

const isCount = (value: number | undefined): value is number => Number.isSafeInteger(value) && value! >= 0;

const persistCounts = ({ grants, ...entry }: AuthorizedGrantsEntry): AuthorizedGrantsEntry => {
	const count = isCount(entry.count) ? entry.count : (grants?.length ?? 0);
	return {
		grants: [],
		count,
		paykitOnly: isCount(entry.paykitOnly) && entry.paykitOnly <= count ? entry.paykitOnly : undefined,
		status: 'idle',
		hasLoaded: false,
	};
};

export const persistAuthorizedGrantCounts = (state: AuthorizedGrantsState): AuthorizedGrantsState => ({
	byPubky: Object.fromEntries(
		Object.entries(state.byPubky ?? {}).map(([pubky, entry]) => [pubky, persistCounts(entry)]),
	),
});
