/**
 * useDeepLinkHandler Hook
 *
 * Handles deeplinks from Redux state using the unified input system.
 * This hook watches the deepLink Redux state and routes parsed inputs to handlers.
 */

import { useEffect } from 'react';
import { useDispatch, useSelector } from 'react-redux';
import { getAllPubkys, getAuthorizablePubkys, getDeepLink } from '../store/selectors/pubkySelectors';
import { setDeepLink } from '../store/slices/pubkysSlice';
import { InputAction, ParsedInput } from '../utils/inputParser';
import { beginAuthReview } from '../utils/authReview';
import { findStoredPubky } from '../utils/expectedSigner';
import { truncatePubky } from '../utils/pubky';
import { actionRequiresPubky } from '../utils/inputRouter';
import {
	routeInputWithContext,
	showAuthPubkySelection,
	handleNoPubkysAvailable,
	handleExpectedSignerUnavailable,
} from '../utils/inputHandlerUtils';
import { showSheet } from '../sheets/sheetNavigation.tsx';
import { markPasskeyEnablePromptSeen, shouldShowEnablePasskeyPrompt } from '../passkey/enablePrompt.ts';

/**
 * Hook for handling deeplinks using the unified input system
 *
 */
export const useDeepLinkHandler = (paused = false): void => {
	const dispatch = useDispatch();
	const deepLink = useSelector(getDeepLink);
	const authorizablePubkys = useSelector(getAuthorizablePubkys);
	const allPubkys = useSelector(getAllPubkys);

	useEffect(() => {
		if (!deepLink) return;
		let cancelled = false;
		const isCurrent = beginAuthReview(() => !cancelled);
		// A queued link supersedes reviews that are waiting for the revoke sheet to close.
		if (paused) return;

		const maybePromptPasskeyEnable = async (
			parsedInput: ParsedInput,
			resolvedPubky: string | undefined,
		): Promise<boolean> => {
			if (parsedInput.data.action !== InputAction.Auth) return false;
			const shouldPrompt = await shouldShowEnablePasskeyPrompt({
				authUrl: parsedInput.data.rawUrl,
				isDeeplink: parsedInput.source === 'deeplink',
			});
			if (!isCurrent() || !shouldPrompt) return false;
			markPasskeyEnablePromptSeen();
			dispatch(setDeepLink(''));
			showSheet('enable-passkey', {
				pendingAuth: { parsedInput, pubky: resolvedPubky },
			});
			return true;
		};

		const processDeepLink = async (): Promise<void> => {
			// Parse the stored deeplink (App.tsx stores ParsedInput as JSON)
			let parsedInput: ParsedInput;
			try {
				parsedInput = JSON.parse(deepLink);
			} catch {
				// If parsing fails, clear the deeplink and exit
				dispatch(setDeepLink(''));
				return;
			}

			// Validate it's a proper ParsedInput object (has action and data properties)
			if (!parsedInput.action || !parsedInput.data) {
				dispatch(setDeepLink(''));
				return;
			}

			// Check if action requires a pubky selection
			if (actionRequiresPubky(parsedInput.action)) {
				const expectedSigner =
					parsedInput.data.action === InputAction.Auth ? parsedInput.data.params.expectedSigner : undefined;
				if (expectedSigner) {
					// The request names its pubky: use it without asking, or explain why not.
					const pubky = findStoredPubky(authorizablePubkys, expectedSigner);
					if (pubky) {
						if (await maybePromptPasskeyEnable(parsedInput, pubky)) return;
						if (!isCurrent()) return;
						await routeInputWithContext(parsedInput, pubky, 'deeplink', dispatch);
						return;
					}
					dispatch(setDeepLink(''));
					handleExpectedSignerUnavailable(
						truncatePubky(expectedSigner),
						findStoredPubky(allPubkys, expectedSigner) !== undefined,
					);
					return;
				}

				const authorizablePubkyKeys = Object.keys(authorizablePubkys);

				if (authorizablePubkyKeys.length === 0) {
					// No authorizable pubkys - prompt user to set one up
					dispatch(setDeepLink(''));
					handleNoPubkysAvailable(allPubkys);
					return;
				}

				const resolvedPubky = authorizablePubkyKeys.length === 1 ? authorizablePubkyKeys[0] : undefined;
				if (await maybePromptPasskeyEnable(parsedInput, resolvedPubky)) return;
				if (!isCurrent()) return;

				if (!resolvedPubky) {
					showAuthPubkySelection(parsedInput, 'deeplink');
					return;
				}

				// Single pubky - use it directly
				await routeInputWithContext(parsedInput, resolvedPubky, 'deeplink', dispatch);
				return;
			}

			// Action doesn't require pubky selection - route directly
			await routeInputWithContext(parsedInput, undefined, 'deeplink', dispatch);
		};

		processDeepLink();
		return () => {
			cancelled = true;
		};
		// Note: allPubkys is intentionally excluded to prevent re-triggering when new pubkys are created
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [paused, deepLink, dispatch, authorizablePubkys]);
};
