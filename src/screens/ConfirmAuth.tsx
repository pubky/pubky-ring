import React, { memo, ReactElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, BackHandler } from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import type { PubkyAuthDetails } from '@synonymdev/react-native-pubky';
import { err } from '@synonymdev/result';
import { useDispatch, useSelector } from 'react-redux';
import { useTranslation } from 'react-i18next';
import i18n from '../i18n';
import { hideSheet } from '../sheets/sheetNavigation.tsx';
import { isParentGrantPending, performAuth } from '../utils/pubky';
import { DeviceAuthError } from '../utils/deviceAuth';
import { sleep } from '../utils/helpers.ts';
import type { RootState } from '../store';
import { getPubkyName } from '../store/selectors/pubkySelectors.ts';
import { getAlwaysShowAuthDetails } from '../store/selectors/settingsSelectors.ts';
import { openXSuccess, openXError, openXCancel } from '../utils/xCallback.ts';
import { watchAuthReview, watchLinkReviews } from '../utils/authReview.ts';
import { extractXCallbackParams, type AuthParams, type XCallbackParams } from '../utils/inputParser.ts';
import { readQueryValue, requestQueryOf } from '../utils/requestQuery.ts';
import { isExpectedSigner } from '../utils/expectedSigner.ts';
import { SheetCard, SheetLayout, SheetScreen } from '../components/Sheet.tsx';
import SafeAreaInset from '../components/SafeAreaInset.tsx';
import CircularProgressBar from '../components/CircularProgressBar.tsx';
import AuthRequestContent, { AUTH_SUCCESS_FADE_DURATION } from '../components/AuthRequestContent.tsx';
import PermissionCard from '../components/PermissionCard.tsx';
import GrantClientId from '../components/GrantClientId';
import { TextSmM, TextXsM } from '../theme/typography';
import { authLink, onAuthLinkBack } from '../authLink/native';
import type { AuthStackParamList, ConfirmAuthPayload, SelectPubkyPayload } from '../sheets/types.ts';
import { syncAuthorizedGrantsAfterAuth } from '../utils/authorizedGrants.ts';
import { getAuthorizedGrantCount } from '../store/selectors/authorizedGrantsSelectors.ts';
import { buildApprovedCapabilities, hasEncryptionCapabilities } from '../utils/authCapabilities.ts';
import { publishPasskeyReadyHint } from '../passkey/readyHint.ts';
import DispatchEnrollmentCard from '../components/DispatchEnrollmentCard.tsx';
import {
	DispatchError,
	holdWhileLeaving,
	isDispatchEnrollmentUrl,
	isLongRefusal,
	noteOutdatedShown,
	OUTDATED_REVIEW,
	reviewDispatchEnrollment,
	showResult,
	toastTime,
	watchDispatchTurns,
	type DispatchEnrollmentReview,
} from '../utils/dispatch.ts';

const CONFIRM_AUTH_TIMEOUT_MS = 60000;
const LINK_ARRIVAL_MS = 1000;
// A timer that is later than this was held up while Ring was suspended.
const LATE_TIMER_MS = 100;

/** The code and the text of a failure for the app that asked. */
const errorForApp = (error: Error): [code: string, message: string] =>
	error instanceof DispatchError ? [error.code, error.appMessage] : ['AUTH_FAILED', error.message];

/**
 * Says when Ring couldn't open the app that asked for a Paykit enrollment, so the user goes there.
 * Takes the place of the message with the `reason` of a failure, so it repeats that, but last: a
 * toast cuts off a long text.
 */
const checkReturned = async (
	opened: Promise<boolean>,
	failed: 'auth.dispatchReturnFailed' | 'auth.dispatchCancelFailed',
	reason?: Error,
): Promise<void> => {
	if (await opened) return;
	const description = reason ? `${i18n.t(failed)} ${reason.message}` : i18n.t(failed);
	showResult({ type: 'error', title: i18n.t('common.error'), description, ...toastTime(reason) });
};

/** The app that a request returns to: the scheme of its URL, for a website the origin. */
const returnsTo = ({ xCancel, xError, xSuccess }: XCallbackParams = {}): string | undefined =>
	(xCancel || xError || xSuccess)
		?.match(/^https?:\/\/[^/?#]+|^(?!https?:)[^:]+:\/\//i)?.[0]
		.toLowerCase()
		.replace(/^(https:.*):0*443$|^(http:.*):0*80$/, '$1$2');

/** What a sheet that opens for a request is given: the parsed request, or the link as it came. */
type RequestRoute = {
	params?: {
		params?: Partial<ConfirmAuthPayload & SelectPubkyPayload>;
		pendingAuth?: { parsedInput: { rawInput: string; data?: { params?: Partial<AuthParams> } } };
	};
};

/**
 * Whether the newest of `routes` is a request of the same app: one with its client ID, or the same
 * secret if neither has a client ID, or one that returns to the same app.
 */
const isAskedAgain = (
	routes: unknown[] = [],
	{ client_id, secret }: PubkyAuthDetails,
	xCallback?: XCallbackParams,
): boolean => {
	const { params: request, pendingAuth } = (routes.at(-1) as RequestRoute | undefined)?.params ?? {};
	const parsed = pendingAuth?.parsedInput.data?.params;
	const link = (request?.deepLink ?? pendingAuth?.parsedInput.rawInput ?? '').trim();
	const query = requestQueryOf(link) ?? '';
	const newer = request?.authDetails ?? {
		client_id: readQueryValue(query, 'cid'),
		secret: parsed?.secret ?? readQueryValue(query, 'secret'),
	};
	const hasClientId = client_id || newer.client_id;
	const isSameApp = hasClientId ? client_id === newer.client_id : !!secret && secret === newer.secret;
	const target = returnsTo(xCallback);
	const newerCallback = request?.xCallback ?? parsed?.xCallback ?? extractXCallbackParams(query);
	return isSameApp || (!!target && target === returnsTo(newerCallback));
};

type Props = NativeStackScreenProps<AuthStackParamList, 'ConfirmAuth'>;

type RequestProps = { payload: ConfirmAuthPayload } & (
	| { navigation: Props['navigation']; focused: boolean; link?: never }
	| {
			link: { requestId: string; close: () => void; chooseAgain?: () => void };
			navigation?: never;
			focused?: never;
	  }
);

const closeAuthSheet = (): void => hideSheet('auth');

export const ConfirmAuthRequest = ({ payload, navigation, focused, link }: RequestProps): ReactElement => {
	const { t } = useTranslation();
	const { pubky, authUrl, authDetails, xCallback, isDeeplink, managementWarning } = payload;
	const close = link?.close ?? closeAuthSheet;
	const isLink = !!link;
	const isParentGrant = authDetails.kind === 'parent_grant';
	const isDispatchEnrollment = useMemo(() => !isParentGrant && isDispatchEnrollmentUrl(authUrl), [authUrl, isParentGrant]);
	const dispatch = useDispatch();
	const alwaysShowDetails = useSelector(getAlwaysShowAuthDetails);
	const [showDetails, setShowDetails] = useState(isParentGrant || isDispatchEnrollment || alwaysShowDetails);
	const [dispatchReview, setDispatchReview] = useState<DispatchEnrollmentReview>();
	const [dispatchFailure, setDispatchFailure] = useState<Error>();
	const [reviewRound, setReviewRound] = useState(0);
	const [progress, setProgress] = useState<
		'idle' | 'authorizing' | 'sendingParent' | 'sendingLink' | 'refused'
	>('idle');
	const sendingParent = progress === 'sendingParent';
	const authorizing = progress === 'authorizing' || progress === 'sendingLink' || sendingParent;
	const approvalRefused = progress === 'refused';
	const [isAuthorized, setIsAuthorized] = useState(false);
	const sendingLink = progress === 'sendingLink' && !isAuthorized;
	const [encryptionApproved, setEncryptionApproved] = useState(!isParentGrant);
	// How often the deadline was put off, so that the countdown starts again with it.
	const [extraWaits, setExtraWaits] = useState(0);
	const request = useRef<{
		authorizing: boolean;
		finished: boolean;
		parentSubmitted: boolean;
		linkSubmitted: boolean;
		/** What the sheet shows may have changed while the approval was under way. */
		reviewDue?: boolean;
		refusal?: DispatchError;
		/** The refusal is of the approval: no other review takes its place. */
		approvalRefused?: boolean;
		/** The same app asked again beside this sheet: a cancel at the deadline could end the newer request. */
		askedAgain?: boolean;
		expired?: boolean;
	}>({ authorizing: false, finished: false, parentSubmitted: false, linkSubmitted: false });
	const activeAuth = useRef<AbortController | null>(null);
	const [isLatestReview] = useState(watchAuthReview);
	useEffect(
		() => () => {
			activeAuth.current?.abort();
			request.current.finished = true;
		},
		[],
	);
	const pubkyName = useSelector((state: RootState) => getPubkyName(state, pubky));
	const authorizedGrantCount = useSelector((state: RootState) => getAuthorizedGrantCount(state, pubky));
	const capabilities = useMemo(() => authDetails.capabilities ?? [], [authDetails.capabilities]);
	const hasEncryption = hasEncryptionCapabilities(capabilities);
	const approvedCapabilities = useMemo(
		() => buildApprovedCapabilities(capabilities, encryptionApproved),
		[capabilities, encryptionApproved],
	);
	const emptyParentApproval = isParentGrant && approvedCapabilities.length === 0;
	const dispatchBlocked = isDispatchEnrollment && !dispatchReview;

	const handleClose = useCallback(() => {
		activeAuth.current?.abort();
		close();
	}, [close]);
	const returnSuccess = useCallback(async (): Promise<void> => {
		const opened = openXSuccess(xCallback);
		if (isDispatchEnrollment) await checkReturned(opened, 'auth.dispatchReturnFailed');
		else await opened;
	}, [isDispatchEnrollment, xCallback]);
	const returnError = useCallback(
		async (code: string, message: string, reason: Error): Promise<void> => {
			const opened = openXError(xCallback, code, message);
			if (isDispatchEnrollment) await checkReturned(opened, 'auth.dispatchReturnFailed', reason);
			else await opened;
		},
		[isDispatchEnrollment, xCallback],
	);
	const showFailure = useCallback(
		(title: string, error: Error): void => {
			showResult({ type: 'error', title, description: error.message, ...toastTime(error) });
			noteOutdatedShown(pubky, error);
		},
		[pubky],
	);
	const showSuccess = useCallback((): void => {
		request.current.finished = true;
		setIsAuthorized(true);
	}, []);
	const leaveAfterSuccess = useCallback(
		async (signal: AbortSignal): Promise<void> => {
			if (!xCallback?.xSuccess) return;
			// The approval has started a run, which can end meanwhile.
			holdWhileLeaving();
			await sleep(AUTH_SUCCESS_FADE_DURATION + 300);
			if (!signal.aborted) handleClose();
			await returnSuccess();
		},
		[handleClose, returnSuccess, xCallback],
	);

	useEffect(() => {
		if (!isDispatchEnrollment) return;
		let active = true;
		const isOpen = (): boolean =>
			active && !request.current.authorizing && !request.current.finished && !request.current.approvalRefused;
		const refuse = (error: Error): void => {
			if (!isOpen()) return;
			if (error instanceof DispatchError) request.current.refusal = error;
			setDispatchFailure(error);
			setDispatchReview(undefined);
		};
		const refused = i18n.t('auth.dispatchRefused.any');
		if (hasEncryption) {
			// Granted exactly as the app asked, and an enrollment can't grant encrypted data.
			refuse(new DispatchError('dispatch-refused/encryption', refused));
			return;
		}
		request.current.reviewDue = false;
		let newest = 0;
		const review = async (): Promise<void> => {
			newest += 1;
			const current = newest;
			const res = await reviewDispatchEnrollment(authUrl, pubky).catch(() =>
				err<DispatchEnrollmentReview>(new Error(refused)),
			);
			// A newer one shows what a run changed since.
			if (!active || current !== newest) return;
			if (!isOpen()) {
				// It counts if the approval under way comes to nothing.
				request.current.reviewDue = true;
				return;
			}
			if (res.isErr()) {
				refuse(res.error);
				return;
			}
			if (!res.value.approvalSent) {
				request.current.refusal = undefined;
				setDispatchFailure(undefined);
				setDispatchReview(res.value);
				return;
			}
			// Approved before, and the app has its answer: nothing to ask, back to the app.
			const controller = new AbortController();
			activeAuth.current = controller;
			showSuccess();
			leaveAfterSuccess(controller.signal).then();
		};
		review().then();
		// A run may renew the certificate that this approval replaces, and only what the user confirmed is
		// approved: show what the run left.
		const stopWatching = watchDispatchTurns(pubky, () => {
			if (isOpen()) review().then();
			else request.current.reviewDue = true;
		});
		return () => {
			active = false;
			stopWatching();
		};
	}, [authUrl, reviewRound, hasEncryption, isDispatchEnrollment, leaveAfterSuccess, pubky, showSuccess]);

	const dismissRequest = useCallback(() => {
		activeAuth.current?.abort();
		if (request.current.finished) return;
		request.current.finished = true;
		if (request.current.parentSubmitted) return;
		if ((isParentGrant || isDispatchEnrollment) && !request.current.authorizing && isParentGrantPending(authUrl))
			return;
		const { refusal } = request.current;
		// Also when the same app asked again: it gets an answer to the approval it was refused.
		if (refusal && xCallback?.xError) {
			checkReturned(openXError(xCallback, ...errorForApp(refusal)), 'auth.dispatchReturnFailed');
			return;
		}
		if (request.current.expired && request.current.askedAgain) return;
		const opened = openXCancel(xCallback);
		if (isDispatchEnrollment) checkReturned(opened, 'auth.dispatchCancelFailed');
	}, [authUrl, isParentGrant, isDispatchEnrollment, xCallback]);

	const handleDeny = useCallback(() => {
		// Once native delivery starts, leaving the sheet cannot recall the approval.
		if (request.current.linkSubmitted) return;
		dismissRequest();
		close();
	}, [dismissRequest, close]);
	const onDetailsBack = useCallback(() => {
		if (isParentGrant || isDispatchEnrollment) handleDeny();
		else setShowDetails(false);
		return true;
	}, [isParentGrant, isDispatchEnrollment, handleDeny]);

	const reviewBack = showDetails ? onDetailsBack : link?.chooseAgain;
	useEffect(() => {
		if (link) {
			const back = !isAuthorized && !authorizing && reviewBack ? reviewBack : handleDeny;
			return onAuthLinkBack(link.requestId, back);
		}
		if (!focused) return;
		if (!isParentGrant && !isDispatchEnrollment && (!showDetails || isAuthorized || authorizing)) return;
		const subscription = BackHandler.addEventListener('hardwareBackPress', onDetailsBack);
		return () => subscription.remove();
	}, [
		link,
		focused,
		isParentGrant,
		isDispatchEnrollment,
		showDetails,
		isAuthorized,
		authorizing,
		onDetailsBack,
		reviewBack,
		handleDeny,
	]);

	useEffect(
		() =>
			navigation?.getParent()?.addListener('beforeRemove', event => {
				// A root RESET means that another sheet replaced this one. If the same app asked again, a
				// cancel would take the user back to it, and could end the newer request.
				const { type, payload: target } = event.data.action;
				const routes = (target as { routes?: unknown[] } | undefined)?.routes;
				if (type === 'RESET' && isAskedAgain(routes, authDetails, xCallback)) {
					activeAuth.current?.abort();
					request.current.finished = true;
					return;
				}
				dismissRequest();
			}),
		[authDetails, navigation, dismissRequest, xCallback],
	);

	// The Android link sheet opens beside the full app, so no RESET tells that the same app asked again there.
	useEffect(() => {
		if (isLink) return;
		return watchLinkReviews(({ rawUrl, params }) => {
			const newer = { params: { pendingAuth: { parsedInput: { rawInput: rawUrl, data: { params } } } } };
			if (isExpectedSigner(pubky, params.expectedSigner) && isAskedAgain([newer], authDetails, xCallback))
				request.current.askedAgain = true;
		});
	}, [authDetails, isLink, pubky, xCallback]);

	// Show success briefly while visible. Android can suspend timers when the sheet is hidden.
	useEffect(() => {
		if (!link || !isAuthorized) return;
		// The approval has started a run, which can end meanwhile.
		holdWhileLeaving();
		if (AppState.currentState === 'background') {
			handleClose();
			return;
		}
		const timer = setTimeout(handleClose, AUTH_SUCCESS_FADE_DURATION + 300);
		const subscription = AppState.addEventListener('change', state => {
			if (state !== 'background') return;
			clearTimeout(timer);
			handleClose();
		});
		return () => {
			clearTimeout(timer);
			subscription.remove();
		};
	}, [link, isAuthorized, handleClose]);

	useEffect(() => {
		if (isAuthorized || sendingParent || sendingLink) return;
		let timeout: ReturnType<typeof setTimeout>;
		const expireAfterDeadline = (isLatest: () => boolean): void => {
			const expire = (): void => {
				if (request.current.authorizing && request.current.parentSubmitted) return;
				// A newer link is being opened and takes this sheet's place, unless it comes to nothing. The
				// Android link sheet is replaced by Android itself.
				if (isLink || isLatest()) {
					request.current.expired = true;
					handleDeny();
				} else {
					setExtraWaits(count => count + 1);
					expireAfterDeadline(watchAuthReview());
				}
			};
			const deadline = Date.now() + CONFIRM_AUTH_TIMEOUT_MS;
			timeout = setTimeout(() => {
				// The link that woke Ring may arrive just after this. Only one wait, as that can be late, too.
				if (Date.now() - deadline > LATE_TIMER_MS) timeout = setTimeout(expire, LINK_ARRIVAL_MS);
				else expire();
			}, CONFIRM_AUTH_TIMEOUT_MS);
		};
		// Anew once the approval was refused: that leaves the user the whole time to read why.
		expireAfterDeadline(isLatestReview);
		return () => clearTimeout(timeout);
	}, [approvalRefused, handleDeny, isAuthorized, isLatestReview, isLink, sendingParent, sendingLink]);

	const handleAuth = useCallback(async () => {
		if (request.current.authorizing || request.current.finished || emptyParentApproval || dispatchBlocked) return;
		if ((isParentGrant || isDispatchEnrollment) && isParentGrantPending(authUrl)) return;
		request.current.authorizing = true;
		request.current.parentSubmitted = false;
		const controller = new AbortController();
		activeAuth.current = controller;
		setProgress('authorizing');
		let ownsApproval = false;
		try {
			if (link) {
				ownsApproval = await authLink.beginApproval(link.requestId);
				if (!ownsApproval || controller.signal.aborted) return;
			}
			const approval =
				isParentGrant || hasEncryption
					? approvedCapabilities.map(({ path, permission }) => `${path}:${permission}`).join(',')
					: undefined;
			const res = await performAuth({
				pubky,
				authUrl,
				dispatch,
				approvedCapabilities: approval,
				isParentGrant,
				dispatchEnrollment: isDispatchEnrollment ? dispatchReview : undefined,
				signal: controller.signal,
				onLinkSubmit: link
					? () => {
							request.current.linkSubmitted = true;
							setProgress('sendingLink');
						}
					: undefined,
				onParentGrantSubmit: () => {
					request.current.parentSubmitted = true;
					setProgress('sendingParent');
				},
			});
			// Also when the sheet was closed meanwhile: the app is approved.
			if (res.isOk()) {
				syncAuthorizedGrantsAfterAuth({
					pubky,
					dispatch,
					currentCount: authorizedGrantCount,
					isGrantAuth: authDetails.kind === 'signin_grant' || authDetails.kind === 'signup_grant',
				}).then();
			}
			if (controller.signal.aborted || request.current.finished) {
				if (!request.current.parentSubmitted) return;
				// Delivery continues after dismissal. A QR request may have no error callback.
				if (res.isOk()) {
					if (xCallback?.xSuccess) await returnSuccess();
					else showResult({ type: 'success', title: t('auth.authorizedTitle'), description: t('auth.parentDelivered') });
				} else if (xCallback?.xError) {
					await returnError(...errorForApp(res.error), res.error);
				} else {
					showFailure(t('auth.parentDeliveryFailed'), res.error);
				}
				return;
			}
			if (res.isErr()) {
				if (res.error instanceof DeviceAuthError && res.error.code === 'cancelled') return;
				showFailure(t('common.error'), res.error);
				if (xCallback?.xError && isLongRefusal(res.error)) {
					// The text names what to tap in Ring, but the app opens in front of Ring once it has its answer. So
					// the text stays in the sheet, too, and the app hears of it when the sheet is closed.
					request.current.parentSubmitted = false;
					request.current.reviewDue = false;
					request.current.approvalRefused = true;
					request.current.refusal = res.error;
					setDispatchFailure(res.error);
					setDispatchReview(undefined);
					return;
				}
				if (res.error instanceof DispatchError && OUTDATED_REVIEW.includes(res.error.code)) {
					// The signer may have renewed the app's certificate since the review, or the pubky may be at
					// another Dispatch: show it as it is now. The app hears how that ends, not of this refusal.
					request.current.parentSubmitted = false;
					request.current.reviewDue = true;
					setDispatchReview(undefined);
					return;
				}
				if (!(res.error instanceof DeviceAuthError))
					await returnError(...errorForApp(res.error), res.error);
				return;
			}
			showSuccess();
			if (!isParentGrant) publishPasskeyReadyHint({ authUrl, isDeeplink }).catch(() => false);
			await leaveAfterSuccess(controller.signal);
		} catch (e: unknown) {
			if (controller.signal.aborted || request.current.finished) return;
			const error = e as Error;
			const errorMsg =
				error.message === 'Authentication request timed out'
					? t('auth.timeoutError')
					: error.message || t('confirmAuth.errorOccurred');
			showResult({
				type: 'error',
				title: t('common.error'),
				description: errorMsg,
				autoHide: true,
				durationMs: 20000,
			});
			console.error('Auth error:', error);
			await returnError('AUTH_ERROR', errorMsg, new Error(errorMsg));
		} finally {
			request.current.authorizing = false;
			request.current.linkSubmitted = false;
			if (activeAuth.current === controller) activeAuth.current = null;
			if (!request.current.finished) {
				if (link && ownsApproval) authLink.endApproval(link.requestId);
				setProgress(request.current.approvalRefused ? 'refused' : 'idle');
				if (request.current.reviewDue && !request.current.parentSubmitted) setReviewRound(count => count + 1);
			}
		}
	}, [
		approvedCapabilities,
		link,
		authDetails.kind,
		authUrl,
		authorizedGrantCount,
		hasEncryption,
		isParentGrant,
		emptyParentApproval,
		dispatchBlocked,
		isDispatchEnrollment,
		dispatchReview,
		isDeeplink,
		xCallback,
		dispatch,
		leaveAfterSuccess,
		returnError,
		returnSuccess,
		showFailure,
		showSuccess,
		pubky,
		t,
		request,
	]);

	const requestTitle = sendingParent
		? 'auth.parentSending'
		: isParentGrant
			? 'auth.authorizeParent'
			: 'auth.authorize';
	const requestView = showDetails ? 'details' : 'basic';
	const canGoBack = !isAuthorized && (!authorizing || isParentGrant || isDispatchEnrollment);

	const Layout = link ? SheetLayout : SheetScreen;
	const content = (
		<Layout
			id="auth"
			title={t(isAuthorized ? 'auth.authorizedTitle' : requestTitle)}
			titleTestID="confirm-auth-title"
			showBottomSafeAreaInset={false}
			showBackButton={canGoBack}
			onBackPress={canGoBack ? reviewBack : undefined}
			headerRight={
				!isAuthorized && !sendingParent && !sendingLink ? (
					<CircularProgressBar
						key={`${approvalRefused}:${extraWaits}`}
						duration={CONFIRM_AUTH_TIMEOUT_MS}
						size={24}
						drain
					/>
				) : undefined
			}
		>
			{sendingParent && !isAuthorized && (
				<TextSmM accessibilityLiveRegion="polite">{t('common.staysRunning')}</TextSmM>
			)}
			<AuthRequestContent
				compact={!!link}
				view={isAuthorized ? 'success' : requestView}
				pubky={pubky}
				name={pubkyName}
				capabilities={capabilities}
				encryptionApproved={encryptionApproved}
				onEncryptionApprovedChange={setEncryptionApproved}
				encryptionFixed={isDispatchEnrollment}
				managementWarning={managementWarning}
				isParentGrant={isParentGrant}
				approvalError={
					emptyParentApproval
						? t('auth.parentEmptySelection')
						: dispatchBlocked
							? (dispatchFailure?.message ?? t('auth.dispatchChecking'))
							: undefined
				}
				detailsHeader={
					dispatchReview ? (
						<DispatchEnrollmentCard review={dispatchReview} />
					) : (
						isParentGrant && (
						<>
							<PermissionCard testID="ParentGrantHolder">
								<TextXsM>{t('auth.holderId')}</TextXsM>
								<GrantClientId value={authDetails.client_id} />
								<TextXsM>{t('auth.holderPublicKey')}</TextXsM>
								<TextSmM colorName="foreground" selectable>
									{authDetails.client_public_key}
								</TextSmM>
							</PermissionCard>
							<TextSmM>{t('auth.parentDelegation')}</TextSmM>
						</>
						)
					)
				}
				relay={authDetails.relay}
				authorizing={authorizing}
				onShowDetails={() => setShowDetails(true)}
				onConfirm={handleAuth}
				confirmKey={JSON.stringify(dispatchReview)}
				onDone={handleClose}
				onEscape={handleDeny}
			/>
			<SafeAreaInset edge="bottom" />
		</Layout>
	);
	return link ? (
		<SheetCard compact dismissEnabled={!sendingLink} onBackdropPress={handleDeny} onDragDismiss={handleDeny}>
			{content}
		</SheetCard>
	) : (
		content
	);
};

// Reset consent state when the request or selected identity changes.
const ConfirmAuth = ({ route, navigation }: Props): ReactElement => {
	const focused = useIsFocused();
	return (
		<ConfirmAuthRequest
			key={`${route.params.pubky}:${route.params.authUrl}`}
			payload={route.params}
			navigation={navigation}
			focused={focused}
		/>
	);
};

export default memo(ConfirmAuth);
