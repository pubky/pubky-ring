/**
 * Auth Action Handler
 *
 * Handles authentication requests from any input source.
 * This consolidates all auth URL processing logic.
 */

import { Result, ok, err } from '@synonymdev/result';
import { grantDelegationSupport, parseDeepLink } from '@synonymdev/react-native-pubky';
import type { PubkyAuthDetails, PubkyDeepLinkDetails } from '@synonymdev/react-native-pubky';
import { showToast } from '../toast';
import { showSheet, waitForSheetToClose } from '../../sheets/sheetNavigation.tsx';
import { InputAction, AuthParams, XCallbackParams, hasAuthRelayTransport } from '../inputParser';
import { ActionContext } from '../inputRouter';
import { isParentGrantPending, performAuth, truncatePubky } from '../pubky';
import { expectedSignerOfUrl, isExpectedSigner, toZ32Pubky } from '../expectedSigner';
import { getErrorMessage } from '../errorHandler';
import { getAuthorizedGrantCountFromStore, getAutoAuthFromStore } from '../store-helpers';
import { openXSuccess, openXError } from '../xCallback';
import i18n from '../../i18n';
import type { ConfirmAuthPayload } from '../../sheets/types.ts';
import { syncAuthorizedGrantsAfterAuth } from '../authorizedGrants.ts';
import { publishPasskeyReadyHint } from '../../passkey/readyHint.ts';
import { beginAuthReview } from '../authReview';
import { isDispatchEnrollmentUrl, isReservedClientId, showResult } from '../dispatch.ts';
import { needsManagementWarning } from '../managementWarning.ts';

export type AuthActionData = {
	action: InputAction.Auth;
	params: AuthParams;
	rawUrl: string;
};

// A parent grant lets its holder authorize other apps, and a Dispatch enrollment hands an app
// payment permissions, so both always need explicit review.
export const canSkipAuthReview = (kind: AuthParams['kind'], authUrl: string): boolean =>
	kind !== 'parent_grant' && !isDispatchEnrollmentUrl(authUrl) && getAutoAuthFromStore();

const isAuthKind = (kind: PubkyDeepLinkDetails['kind']): kind is NonNullable<AuthParams['kind']> => {
	return (
		kind === 'signin' ||
		kind === 'signup' ||
		kind === 'signin_grant' ||
		kind === 'signup_grant' ||
		kind === 'parent_grant'
	);
};

const isAuthDetails = (details: PubkyDeepLinkDetails): details is PubkyDeepLinkDetails & PubkyAuthDetails => {
	return isAuthKind(details.kind) && hasAuthRelayTransport(details);
};

export const createConfirmAuthPayload = async ({
	data,
	pubky,
	isDeeplink,
}: {
	data: AuthActionData;
	pubky: string;
	isDeeplink?: boolean;
}): Promise<Result<ConfirmAuthPayload>> => {
	const { expectedSigner } = data.params;
	if (data.params.kind === 'signin_grant') {
		// The URL that will be signed must name the same pubky that was checked.
		const signed = expectedSignerOfUrl(data.rawUrl);
		if (!signed.ok || signed.expectedSigner !== expectedSigner) {
			return err(i18n.t('errors.failedToParseAuth'));
		}
	}
	if (expectedSigner && !isExpectedSigner(pubky, expectedSigner)) {
		return err(i18n.t('auth.expectedSignerMismatch', { pubky: truncatePubky(expectedSigner) }));
	}

	// A pending delivery can finish during parsing or the homeserver support check.
	const inProgress = isDispatchEnrollmentUrl(data.rawUrl)
		? 'auth.dispatchApprovalInProgress'
		: 'auth.parentApprovalInProgress';
	if (isParentGrantPending(data.rawUrl)) return err(i18n.t(inProgress));
	const authResult = await parseDeepLink(data.rawUrl);

	if (authResult.isErr()) {
		const description = authResult.error?.message ?? i18n.t('errors.failedToParseAuth');
		return err(description);
	}

	const authDetails = authResult.value;
	if (!isAuthDetails(authDetails)) {
		return err(i18n.t('errors.failedToParseAuth'));
	}
	if (authDetails.client_id && isReservedClientId(authDetails.client_id)) {
		return err(i18n.t('auth.dispatchRefused.any'));
	}
	if (isParentGrantPending(data.rawUrl)) return err(i18n.t(inProgress));
	if (authDetails.kind === 'parent_grant') {
		const support = await grantDelegationSupport(toZ32Pubky(pubky));
		if (support.isErr() || support.value === 'unknown') return err(i18n.t('auth.delegationUnknown'));
		if (support.value !== 'supported') return err(i18n.t('auth.delegationUnsupported'));
		if (isParentGrantPending(data.rawUrl)) return err(i18n.t('auth.parentApprovalInProgress'));
	}
	// Last, as who manages the pubky can change while the server is asked.
	const managementWarning = await needsManagementWarning(pubky, data.rawUrl, authDetails);
	if (isParentGrantPending(data.rawUrl)) return err(i18n.t(inProgress));

	return ok({
		pubky,
		authUrl: data.rawUrl,
		authDetails: {
			...authDetails,
			capabilities: authDetails.capabilities ?? [],
		},
		xCallback: data.params.xCallback,
		...(isDeeplink ? { isDeeplink: true } : {}),
		...(managementWarning ? { managementWarning: true } : {}),
	});
};

/**
 * Handles auth action - either shows confirmation modal or auto-auths
 */
export const handleAuthAction = async (
	data: AuthActionData,
	context: ActionContext,
): Promise<Result<string>> => {
	const { pubky, dispatch, isDeeplink } = context;
	const { rawUrl } = data;
	const isCurrent = beginAuthReview();

	// Auth requires a pubky
	if (!pubky) {
		showToast({
			type: 'error',
			title: i18n.t('pubky.noSelection'),
			description: i18n.t('pubky.selectToProcess'),
		});
		return err('No pubky provided for authentication');
	}

	const confirmAuthPayload = await createConfirmAuthPayload({ data, pubky, isDeeplink });
	if (!isCurrent()) return ok('superseded');
	if (confirmAuthPayload.isErr()) {
		const description = confirmAuthPayload.error.message;
		showToast({
			type: 'error',
			title: i18n.t('common.error'),
			description,
		});
		return err(description);
	}

	const { xCallback } = data.params;

	if (canSkipAuthReview(confirmAuthPayload.value.authDetails.kind, data.rawUrl)) {
		// Auto-auth flow - no confirmation modal
		return handleAutoAuth({
			pubky,
			authUrl: rawUrl,
			dispatch,
			xCallback,
			isGrantAuth:
				confirmAuthPayload.value.authDetails.kind === 'signin_grant' ||
				confirmAuthPayload.value.authDetails.kind === 'signup_grant',
			isDeeplink,
		});
	}

	// The link has already left Redux. A revocation that opened during validation
	// would block the navigation reset and silently drop this confirmation.
	if (isDeeplink) {
		await waitForSheetToClose('revoke-grant');
		if (!isCurrent()) return ok('superseded');
	}
	return showAuthConfirmation(confirmAuthPayload.value);
};

/**
 * Handles auto-auth flow without user confirmation
 */
const handleAutoAuth = async ({
	pubky,
	authUrl,
	dispatch,
	xCallback,
	isGrantAuth,
	isDeeplink,
}: {
	pubky: string;
	authUrl: string;
	dispatch: ActionContext['dispatch'];
	xCallback?: XCallbackParams;
	isGrantAuth: boolean;
	isDeeplink?: boolean;
}): Promise<Result<string>> => {
	const res = await performAuth({
		pubky,
		authUrl,
		dispatch,
	});

	if (res.isOk()) {
		publishPasskeyReadyHint({ authUrl, isDeeplink }).catch(() => false);
		syncAuthorizedGrantsAfterAuth({
			pubky,
			dispatch,
			currentCount: getAuthorizedGrantCountFromStore(pubky),
			isGrantAuth,
		}).then();
		showResult({
			type: 'success',
			title: i18n.t('common.success'),
			description: i18n.t('auth.authorized', { pubky }),
		});
		await openXSuccess(xCallback);
	} else {
		const errorMessage = getErrorMessage(res.error, i18n.t('errors.authorizationFailed'));
		showResult({
			type: 'error',
			title: i18n.t('common.error'),
			description: errorMessage,
		});
		await openXError(xCallback, 'AUTH_FAILED', errorMessage);
	}

	return res;
};

/**
 * Shows the auth confirmation modal
 */
const showAuthConfirmation = async ({
	pubky,
	authUrl,
	authDetails,
	xCallback,
	isDeeplink,
	managementWarning,
}: ConfirmAuthPayload): Promise<Result<string>> => {
	try {
		showSheet('auth', {
			screen: 'ConfirmAuth',
			params: {
				pubky,
				authUrl,
				authDetails,
				xCallback,
				...(isDeeplink ? { isDeeplink: true } : {}),
				...(managementWarning ? { managementWarning: true } : {}),
			},
		});

		return ok('success');
	} catch (error) {
		const description = i18n.t('errors.failedToParseAuth');
		showToast({
			type: 'error',
			title: i18n.t('common.error'),
			description,
		});
		console.log(`${description}:`, error);
		return err(description);
	}
};
