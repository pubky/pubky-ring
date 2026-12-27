import type { Result } from '@synonymdev/result';
import type { Dispatch } from 'redux';
import i18n from '../i18n';
import {
	incrementAuthorizedGrantCount,
	loadAuthorizedGrantsFailed,
	loadAuthorizedGrantsStarted,
	loadAuthorizedGrantsSucceeded,
	removeAuthorizedGrant,
} from '../store/slices/authorizedGrantsSlice.ts';
import { waitForSheetToClose } from '../sheets/sheetNavigation.tsx';
import { listAuthorizedGrants, revokeAuthorizedGrant } from './pubky.ts';
import type { AuthorizedGrants } from './pubky.ts';
import type { RevokedApp } from '../types/pubky.ts';
import { canManagePubkyGrantsFromStore, getAuthorizedGrantsEntryFromStore } from './store-helpers.ts';
import { enrolledDispatchApps, forgetRevokedApp, settledRevocations } from './dispatch.ts';
import { isPaykitOnly, paykitOnlyGrant, sortGrantsForDisplay } from './grantOrder.ts';
import { enqueue, type PubkyQueue } from './pubkyQueue.ts';

let nextRequestId = 0;
// What reads the apps on this device and puts them in the list, one at a time: an older read never ends
// up there after a newer one.
const updates: PubkyQueue = new Map();
type InFlightRequest = {
	promise: Promise<Result<AuthorizedGrants>>;
	token: symbol;
};
const inFlightRequests = new Map<string, InFlightRequest>();
const AUTHORIZATION_RETRY_DELAYS_MS = [0, 250, 750, 1500];

const wait = (delayMs: number): Promise<void> =>
	new Promise(resolve => {
		setTimeout(resolve, delayMs);
	});

const listAuthorizedGrantsOnce = ({
	pubky,
	dispatch,
	forceReload,
}: {
	pubky: string;
	dispatch: Dispatch;
	forceReload: boolean;
}): Promise<Result<AuthorizedGrants>> => {
	const inFlightRequest = inFlightRequests.get(pubky)?.promise;
	if (inFlightRequest && !forceReload) {
		return inFlightRequest;
	}

	const requestToken = Symbol(pubky);
	const request = (async (): Promise<Result<AuthorizedGrants>> => {
		if (inFlightRequest) {
			try {
				await inFlightRequest;
			} catch {
				// A mutation still needs a fresh request after an unexpected earlier failure.
			}
		}

		try {
			return await listAuthorizedGrants({ pubky, dispatch });
		} finally {
			if (inFlightRequests.get(pubky)?.token === requestToken) {
				inFlightRequests.delete(pubky);
			}
		}
	})();
	inFlightRequests.set(pubky, { promise: request, token: requestToken });
	return request;
};

/** Whether `apps` has `app` as it was noted then: the user can have approved and revoked it anew since. */
const hasRevokedApp = (apps: RevokedApp[], { clientId, grantIds }: RevokedApp): boolean =>
	apps.some(app => app.clientId === clientId && app.grantIds.join() === grantIds.join());

/**
 * Revoke what revoked apps gave themselves before the Dispatch took that, and return the `grants` without it.
 * Only what Ring noted before then: the user can have given them anything else since. The list was asked for
 * after the Dispatch took it for the apps `settled`. For the others it can miss one of these grants.
 */
const endRevokedApps = async (
	pubky: string,
	{ grants, sessionId }: AuthorizedGrants,
	settled: RevokedApp[],
): Promise<AuthorizedGrants['grants']> => {
	const ended: string[] = [];
	for (const app of settledRevocations(pubky)) {
		const isGone = (grantId: string): boolean =>
			hasRevokedApp(settled, app) && !grants.some(grant => grant.grant_id === grantId);
		const left = app.grantIds.filter(grantId => !isGone(grantId));
		// The user can approve the app anew meanwhile.
		const isCurrent = (): boolean => hasRevokedApp(settledRevocations(pubky), app);
		for (const grantId of left) {
			const revoked = await revokeAuthorizedGrant({ pubky, sessionId, grantId, isCurrent }).catch(() => undefined);
			if (revoked?.isOk()) ended.push(grantId);
		}
		if (isCurrent() && left.every(grantId => ended.includes(grantId))) forgetRevokedApp(pubky, app.clientId);
	}
	return grants.filter(grant => !ended.includes(grant.grant_id));
};

// These say what the user can do. Any other error is a technical one, as of the network or the Keychain.
const LIST_ERRORS = [
	'homeservers.signInRequired',
	'homeservers.accountChanged',
	'pubkyErrors.homeserverNotFound',
] as const;

/** What the list says when it can't be loaded. */
const listError = ({ message }: Error): string => {
	if (LIST_ERRORS.some(key => i18n.t(key) === message)) return message;
	console.warn('Failed to load the authorized apps:', message);
	return i18n.t('grants.paykitUnavailable');
};

export const refreshAuthorizedGrants = async ({
	pubky,
	dispatch,
	forceReload = false,
	minimumCount,
}: {
	pubky: string;
	dispatch: Dispatch;
	forceReload?: boolean;
	minimumCount?: number;
}): Promise<Result<AuthorizedGrants>> => {
	nextRequestId += 1;
	const requestId = nextRequestId;
	dispatch(loadAuthorizedGrantsStarted({ pubky, requestId }));

	// Without a new request, the list can be from before that.
	const settled = forceReload ? settledRevocations(pubky) : [];
	const result = await listAuthorizedGrantsOnce({ pubky, dispatch, forceReload });
	if (result.isErr()) {
		await enqueue(updates, pubky, async () => {
			// Read on this device: they have Paykit access whether or not the Homeserver answers.
			const { apps } = await enrolledDispatchApps(pubky);
			dispatch(
				loadAuthorizedGrantsFailed({
					pubky,
					requestId,
					error: listError(result.error),
					enrolled: apps,
				}),
			);
		});
		return result;
	}
	if (minimumCount !== undefined && result.value.grants.length < minimumCount) {
		return result;
	}
	await enqueue(updates, pubky, async () => {
		const { apps, isComplete } = await enrolledDispatchApps(pubky);
		const listed = await endRevokedApps(pubky, result.value, settled);
		const paykitOnly = apps
			.filter(clientId => !listed.some(grant => grant.client_id === clientId))
			.map(paykitOnlyGrant);

		dispatch(
			loadAuthorizedGrantsSucceeded({
				pubky,
				requestId,
				grants: sortGrantsForDisplay([...listed, ...paykitOnly]),
				sessionId: result.value.sessionId,
				...(isComplete ? {} : { error: i18n.t('grants.paykitUnavailable') }),
			}),
		);
	});
	return result;
};

/**
 * Show in a list that was loaded what a signer run changed. An app that left goes without a request, so
 * that none can fail and take the list away. A list that loads just now reads the apps itself, and one
 * that failed shows the apps it read then. One that says that apps may be missing is loaded again, too.
 */
export const showChangedApps = async (pubky: string, dispatch: Dispatch): Promise<void> => {
	// The user reviews an app in it.
	await waitForSheetToClose('revoke-grant');
	const isReloadDue = await enqueue(updates, pubky, async () => {
		const { apps, isComplete } = await enrolledDispatchApps(pubky);
		const { grants, status, error } = getAuthorizedGrantsEntryFromStore(pubky);
		if (status === 'loading') return false;
		// Also in a list that nobody opened yet.
		if (settledRevocations(pubky).length && canManagePubkyGrantsFromStore(pubky)) return true;
		if (!isComplete || status === 'idle') return false;
		if (status === 'error' || error || apps.some(app => !grants.some(grant => grant.client_id === app))) return true;
		for (const grant of grants) {
			if (!isPaykitOnly(grant) || apps.includes(grant.client_id)) continue;
			dispatch(removeAuthorizedGrant({ pubky, grantId: grant.grant_id }));
		}
		return false;
	});
	if (isReloadDue) await refreshAuthorizedGrants({ pubky, dispatch, forceReload: true });
};

export const refreshAuthorizedGrantsAfterAuthorization = async ({
	pubky,
	dispatch,
	currentCount,
}: {
	pubky: string;
	dispatch: Dispatch;
	currentCount: number;
}): Promise<Result<AuthorizedGrants>> => {
	const expectedCount = currentCount + 1;
	dispatch(incrementAuthorizedGrantCount({ pubky }));

	let latestResult: Result<AuthorizedGrants> | undefined;
	for (const [index, delayMs] of AUTHORIZATION_RETRY_DELAYS_MS.entries()) {
		if (delayMs > 0) {
			await wait(delayMs);
		}

		const isFinalAttempt = index === AUTHORIZATION_RETRY_DELAYS_MS.length - 1;
		latestResult = await refreshAuthorizedGrants({
			pubky,
			dispatch,
			forceReload: true,
			minimumCount: isFinalAttempt ? undefined : expectedCount,
		});
		if (latestResult.isErr() || latestResult.value.grants.length >= expectedCount) {
			return latestResult;
		}
	}

	return latestResult!;
};

export const syncAuthorizedGrantsAfterAuth = async ({
	pubky,
	dispatch,
	currentCount,
	isGrantAuth,
}: {
	pubky: string;
	dispatch: Dispatch;
	currentCount: number;
	isGrantAuth: boolean;
}): Promise<void> => {
	if (!canManagePubkyGrantsFromStore(pubky)) {
		return;
	}

	if (isGrantAuth) {
		await refreshAuthorizedGrantsAfterAuthorization({ pubky, dispatch, currentCount });
		return;
	}

	await refreshAuthorizedGrants({ pubky, dispatch, forceReload: true });
};
