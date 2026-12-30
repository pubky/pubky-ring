import React, { ReactElement, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSelector } from 'react-redux';
import { SheetCard, SheetLayout } from '../components/Sheet';
import { shouldShowEnablePasskeyPrompt } from '../passkey/enablePrompt';
import { ConfirmAuthRequest } from '../screens/ConfirmAuth';
import { SelectPubkyContent } from '../screens/SelectPubky';
import { navigationRef } from '../sheets/sheetNavigation';
import type { ConfirmAuthPayload } from '../sheets/types';
import { getAuthorizablePubkys } from '../store/selectors/pubkySelectors';
import { getShowOnboarding, getSignedTermsOfUse } from '../store/selectors/settingsSelectors';
import { type AuthActionData, createConfirmAuthPayload } from '../utils/actions/authAction';
import { beginAuthReview, noteLinkReview } from '../utils/authReview';
import { isDispatchEnrollmentUrl } from '../utils/dispatch';
import { findStoredPubky } from '../utils/expectedSigner';
import { InputAction, parseInput } from '../utils/inputParser';
import { getStore } from '../utils/store-helpers';
import { authLink, onAuthLinkBack } from './native';

type Review = { data: AuthActionData; pubky?: string; canChoose: boolean };

// Use the same parser as the main navigator, including wrapped links and signer constraints.
// Setup, callbacks, delegated approvals and Paykit enrollments need the full app's navigation and
// delivery handling.
const prepareReview = async (url: string, isOpen: () => boolean): Promise<Review | null> => {
	const { data } = await parseInput(url, 'deeplink');
	// Also for a link that goes on to the full app: a request still open there isn't cancelled at its
	// deadline while a newer one opens. Not for a link whose sheet was closed or replaced meanwhile.
	if (data.action !== InputAction.Unknown) beginAuthReview(isOpen);
	if (data.action !== InputAction.Auth || data.params.xCallback) return null;
	if (isDispatchEnrollmentUrl(data.rawUrl)) return null;
	const { kind, expectedSigner } = data.params;
	if (kind !== 'signin' && kind !== 'signin_grant') return null;

	const state = getStore();
	if (!getSignedTermsOfUse(state) || getShowOnboarding(state)) return null;
	if (navigationRef.isReady() && navigationRef.getCurrentRoute()?.name === 'RevokeGrantSheet') return null;

	const pubkys = getAuthorizablePubkys(state);
	const keys = Object.keys(pubkys);
	if (!keys.length) return null;
	const canChoose = !expectedSigner && keys.length > 1;
	const pubky = expectedSigner ? findStoredPubky(pubkys, expectedSigner) : keys[0];
	if (!pubky) return null;
	if (await shouldShowEnablePasskeyPrompt({ authUrl: data.rawUrl, isDeeplink: true })) return null;
	return { data, pubky: canChoose ? undefined : pubky, canChoose };
};

const AuthLink = ({ requestId }: { requestId: string }): ReactElement | null => {
	const { t } = useTranslation();
	const pubkys = useSelector(getAuthorizablePubkys);
	const [review, setReview] = useState<Review>();
	const [payload, setPayload] = useState<ConfirmAuthPayload>();
	const finished = useRef(false);

	const complete = useCallback(
		(openApp: boolean) => {
			if (finished.current) return;
			finished.current = true;
			authLink.complete(requestId, openApp);
		},
		[requestId],
	);
	const close = useCallback(() => complete(false), [complete]);

	useEffect(() => {
		let active = true;
		const isOpen = (): boolean => active && !finished.current;
		const load = async (): Promise<void> => {
			const url = await authLink.readLink(requestId);
			if (!active || !url) return;
			const next = await prepareReview(url, isOpen);
			if (!isOpen()) return;
			if (next) setReview(next);
			else complete(true);
		};
		load().catch(() => {
			if (active) complete(true);
		});
		return () => {
			active = false;
		};
	}, [complete, requestId]);

	useEffect(() => {
		if (!review?.pubky) return;
		let active = true;
		createConfirmAuthPayload({ data: review.data, pubky: review.pubky, isDeeplink: true })
			.then(result => {
				if (!active || finished.current) return;
				if (result.isErr()) complete(true);
				else setPayload(result.value);
			})
			.catch(() => {
				if (active) complete(true);
			});
		return () => {
			active = false;
		};
	}, [review, complete]);

	const shown = review && (payload || !review.pubky) ? review.data : undefined;
	useEffect(() => {
		if (shown) noteLinkReview(shown);
	}, [shown]);

	useEffect(() => {
		if (review?.pubky && !pubkys[review.pubky]) close();
	}, [close, review, pubkys]);

	useEffect(() => {
		if (payload) return;
		return onAuthLinkBack(requestId, close);
	}, [requestId, close, payload]);

	if (payload && review && pubkys[payload.pubky]) {
		const chooseAgain = (): void => {
			setPayload(undefined);
			setReview({ ...review, pubky: undefined });
		};
		return (
			<ConfirmAuthRequest
				payload={payload}
				link={{ requestId, close, chooseAgain: review.canChoose ? chooseAgain : undefined }}
			/>
		);
	}

	if (review && !review.pubky) {
		return (
			<SheetCard compact onBackdropPress={close}>
				<SheetLayout id="auth" title={t('pubky.selectPubky')}>
					<SelectPubkyContent
						compact
						onPubkyPress={pubky => setReview({ ...review, pubky })}
						onCancel={close}
					/>
				</SheetLayout>
			</SheetCard>
		);
	}

	// Avoid flashing an authorization prompt before we know what the link requests.
	return null;
};

export default AuthLink;
