import { createSlice } from '@reduxjs/toolkit';
import type { PayloadAction } from '@reduxjs/toolkit';
import type { GrantInfo } from '../../types/pubky.ts';
import { isPaykitOnly } from '../../utils/grantOrder.ts';
import { removePubky, resetPubkys } from './pubkysSlice.ts';

export type AuthorizedGrantsStatus = 'idle' | 'loading' | 'success' | 'error';

export interface AuthorizedGrantsEntry {
	grants: GrantInfo[];
	count: number;
	/** How many of `count` the homeserver doesn't list. */
	paykitOnly?: number;
	/** How many of `count` have no row of their own, kept for when the list isn't loaded. */
	repeated?: number;
	/** The client IDs of the apps approved for Paykit on this device, while the homeserver's list fails. */
	enrolled?: string[];
	sessionId?: string;
	status: AuthorizedGrantsStatus;
	error?: string;
	hasLoaded: boolean;
	requestId?: number;
}

export interface AuthorizedGrantsState {
	byPubky: Record<string, AuthorizedGrantsEntry>;
}

export const initialState: AuthorizedGrantsState = {
	byPubky: {},
};

const emptyEntry = (): AuthorizedGrantsEntry => ({
	grants: [],
	count: 0,
	status: 'idle',
	hasLoaded: false,
});

const authorizedGrantsSlice = createSlice({
	name: 'authorizedGrants',
	initialState,
	reducers: {
		incrementAuthorizedGrantCount: (state, action: PayloadAction<{ pubky: string }>) => {
			const { pubky } = action.payload;
			const entry = state.byPubky[pubky] ?? emptyEntry();
			state.byPubky[pubky] = {
				...entry,
				count: (entry.count ?? entry.grants.length) + 1,
			};
		},
		loadAuthorizedGrantsStarted: (state, action: PayloadAction<{ pubky: string; requestId: number }>) => {
			const { pubky, requestId } = action.payload;
			const entry = state.byPubky[pubky] ?? emptyEntry();
			state.byPubky[pubky] = {
				...entry,
				status: 'loading',
				// Why some may be missing from the list stays true until this request is answered.
				error: entry.status === 'error' ? undefined : entry.error,
				requestId,
			};
		},
		loadAuthorizedGrantsSucceeded: (
			state,
			action: PayloadAction<{
				pubky: string;
				requestId: number;
				grants: GrantInfo[];
				sessionId: string;
				/** Why some may be missing from the list. */
				error?: string;
			}>,
		) => {
			const { pubky, requestId, grants, sessionId, error } = action.payload;
			if (state.byPubky[pubky]?.requestId !== requestId) {
				return;
			}

			state.byPubky[pubky] = {
				grants,
				count: grants.length,
				paykitOnly: grants.filter(isPaykitOnly).length,
				sessionId,
				status: 'success',
				error,
				hasLoaded: !error || grants.length > 0,
			};
		},
		loadAuthorizedGrantsFailed: (
			state,
			action: PayloadAction<{ pubky: string; requestId: number; error: string; enrolled: string[] }>,
		) => {
			const { pubky, requestId, error, enrolled } = action.payload;
			const entry = state.byPubky[pubky];
			if (!entry || entry.requestId !== requestId) {
				return;
			}

			state.byPubky[pubky] = {
				...entry,
				status: 'error',
				error,
				enrolled,
				requestId: undefined,
			};
		},
		removeAuthorizedGrant: (state, action: PayloadAction<{ pubky: string; grantId: string }>) => {
			const { pubky, grantId } = action.payload;
			const entry = state.byPubky[pubky];
			if (entry) {
				const previousLength = entry.grants.length;
				const isRemoved = (grant: GrantInfo): boolean =>
					grant.grant_id === grantId || (grant.kind === 'child' && grant.parent_id === grantId);
				const removed = entry.grants.filter(isRemoved);
				entry.grants = entry.grants.filter(grant => !isRemoved(grant));
				entry.count = Math.max(0, (entry.count ?? previousLength) - removed.length);
				entry.paykitOnly = Math.max(0, (entry.paykitOnly ?? 0) - removed.filter(isPaykitOnly).length);
				// Ignore a list response started before the server confirmed this revocation. What is left
				// of the list is right without it.
				entry.requestId = undefined;
				if (entry.status === 'loading') entry.status = 'success';
				// An incomplete list without a row has nothing to show while it loads again.
				if (entry.error && !entry.grants.length) entry.hasLoaded = false;
			}
		},
	},
	extraReducers: builder => {
		builder.addCase(removePubky, (state, action) => {
			delete state.byPubky[action.payload];
		});
		builder.addCase(resetPubkys, () => ({ byPubky: {} }));
	},
});

export const {
	incrementAuthorizedGrantCount,
	loadAuthorizedGrantsStarted,
	loadAuthorizedGrantsSucceeded,
	loadAuthorizedGrantsFailed,
	removeAuthorizedGrant,
} = authorizedGrantsSlice.actions;

export default authorizedGrantsSlice.reducer;
