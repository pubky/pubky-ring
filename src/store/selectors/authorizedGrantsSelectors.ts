import type { RootState } from '../../types';
import type { AuthorizedGrantsEntry } from '../slices/authorizedGrantsSlice.ts';
import { repeatedGrants } from '../../utils/grantOrder.ts';

const emptyEntry: AuthorizedGrantsEntry = {
	grants: [],
	count: 0,
	status: 'idle',
	hasLoaded: false,
};

export const getAuthorizedGrantsEntry = (state: RootState, pubky: string): AuthorizedGrantsEntry =>
	state.authorizedGrants.byPubky[pubky] ?? emptyEntry;

/** How many grants the homeserver lists, without the apps that were only approved for Paykit. */
export const getAuthorizedGrantCount = (state: RootState, pubky: string): number => {
	const { count, grants, paykitOnly = 0 } = getAuthorizedGrantsEntry(state, pubky);
	return (count ?? grants.length) - paykitOnly;
};

/** How many apps the user sees: one that connected again counts once. */
export const getAuthorizedAppCount = (state: RootState, pubky: string): number => {
	const { count, grants, repeated = 0 } = getAuthorizedGrantsEntry(state, pubky);
	return (count ?? grants.length) - (grants.length ? repeatedGrants(grants).length : repeated);
};
