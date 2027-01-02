import type { AuthorizedGrantsEntry, AuthorizedGrantsState } from '../slices/authorizedGrantsSlice.ts';
import { repeatedGrants } from '../../utils/grantOrder.ts';

const isCount = (value: number | undefined): value is number => Number.isSafeInteger(value) && value! >= 0;

const persistCounts = ({ grants, ...entry }: AuthorizedGrantsEntry): AuthorizedGrantsEntry => {
	const count = isCount(entry.count) ? entry.count : (grants?.length ?? 0);
	// Without the list, what was counted before stays, as `count` does.
	const repeated = grants?.length ? repeatedGrants(grants).length : entry.repeated;
	return {
		grants: [],
		count,
		paykitOnly: isCount(entry.paykitOnly) && entry.paykitOnly <= count ? entry.paykitOnly : undefined,
		repeated: isCount(repeated) && repeated <= count ? repeated || undefined : undefined,
		status: 'idle',
		hasLoaded: false,
	};
};

export const persistAuthorizedGrantCounts = (state: AuthorizedGrantsState): AuthorizedGrantsState => ({
	byPubky: Object.fromEntries(
		Object.entries(state.byPubky ?? {}).map(([pubky, entry]) => [pubky, persistCounts(entry)]),
	),
});
