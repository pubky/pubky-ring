import React, { memo, ReactElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, BackHandler } from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { showToast } from '../utils/toast';
import { useDispatch, useSelector } from 'react-redux';
import { useTranslation } from 'react-i18next';
import { hideSheet } from '../sheets/sheetNavigation.tsx';
import { isParentGrantPending, performAuth } from '../utils/pubky';
import { DeviceAuthError } from '../utils/deviceAuth';
import { sleep } from '../utils/helpers.ts';
import type { RootState } from '../store';
import { getPubkyName } from '../store/selectors/pubkySelectors.ts';
import { getAlwaysShowAuthDetails } from '../store/selectors/settingsSelectors.ts';
import { openXSuccess, openXError, openXCancel } from '../utils/xCallback.ts';
import { SheetCard, SheetLayout, SheetScreen } from '../components/Sheet.tsx';
import SafeAreaInset from '../components/SafeAreaInset.tsx';
import CircularProgressBar from '../components/CircularProgressBar.tsx';
import AuthRequestContent, { AUTH_SUCCESS_FADE_DURATION } from '../components/AuthRequestContent.tsx';
import PermissionCard from '../components/PermissionCard.tsx';
import GrantClientId from '../components/GrantClientId';
import { TextSmM, TextXsM } from '../theme/typography';
import { authLink, onAuthLinkBack } from '../authLink/native';
import type { AuthStackParamList, ConfirmAuthPayload } from '../sheets/types.ts';
import { syncAuthorizedGrantsAfterAuth } from '../utils/authorizedGrants.ts';
import { getAuthorizedGrantCount } from '../store/selectors/authorizedGrantsSelectors.ts';
import { buildApprovedCapabilities, hasEncryptionCapabilities } from '../utils/authCapabilities.ts';
import { publishPasskeyReadyHint } from '../passkey/readyHint.ts';

const CONFIRM_AUTH_TIMEOUT_MS = 60000;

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
	const { pubky, authUrl, authDetails, xCallback, isDeeplink } = payload;
	const close = link?.close ?? closeAuthSheet;
	const isParentGrant = authDetails.kind === 'parent_grant';
	const dispatch = useDispatch();
	const alwaysShowDetails = useSelector(getAlwaysShowAuthDetails);
	const [showDetails, setShowDetails] = useState(isParentGrant || alwaysShowDetails);
	const [progress, setProgress] = useState<'idle' | 'authorizing' | 'sendingParent' | 'sendingLink'>('idle');
	const authorizing = progress !== 'idle';
	const sendingParent = progress === 'sendingParent';
	const [isAuthorized, setIsAuthorized] = useState(false);
	const sendingLink = progress === 'sendingLink' && !isAuthorized;
	const [encryptionApproved, setEncryptionApproved] = useState(!isParentGrant);
	const request = useRef({
		authorizing: false,
		finished: false,
		parentSubmitted: false,
		linkSubmitted: false,
	});
	const activeAuth = useRef<AbortController | null>(null);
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

	const handleClose = useCallback(() => {
		activeAuth.current?.abort();
		close();
	}, [close]);
	const dismissRequest = useCallback(() => {
		activeAuth.current?.abort();
		if (request.current.finished) return;
		request.current.finished = true;
		if (request.current.parentSubmitted) return;
		if (isParentGrant && !request.current.authorizing && isParentGrantPending(authUrl)) return;
		openXCancel(xCallback);
	}, [authUrl, isParentGrant, xCallback]);

	const handleDeny = useCallback(() => {
		// Once native delivery starts, leaving the sheet cannot recall the approval.
		if (request.current.linkSubmitted) return;
		dismissRequest();
		close();
	}, [dismissRequest, close]);
	const onDetailsBack = useCallback(() => {
		if (isParentGrant) handleDeny();
		else setShowDetails(false);
		return true;
	}, [isParentGrant, handleDeny]);

	const reviewBack = showDetails ? onDetailsBack : link?.chooseAgain;
	useEffect(() => {
		if (link) {
			const back = !isAuthorized && !authorizing && reviewBack ? reviewBack : handleDeny;
			return onAuthLinkBack(link.requestId, back);
		}
		if (!focused || (!isParentGrant && (!showDetails || isAuthorized || authorizing))) return;
		const subscription = BackHandler.addEventListener('hardwareBackPress', onDetailsBack);
		return () => subscription.remove();
	}, [
		link,
		focused,
		isParentGrant,
		showDetails,
		isAuthorized,
		authorizing,
		onDetailsBack,
		reviewBack,
		handleDeny,
	]);

	useEffect(
		() => navigation?.getParent()?.addListener('beforeRemove', dismissRequest),
		[navigation, dismissRequest],
	);

	// Show success briefly while visible. Android can suspend timers when the sheet is hidden.
	useEffect(() => {
		if (!link || !isAuthorized) return;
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
		const timeout = setTimeout(() => {
			if (request.current.authorizing && request.current.parentSubmitted) return;
			handleDeny();
		}, CONFIRM_AUTH_TIMEOUT_MS);
		return () => clearTimeout(timeout);
	}, [handleDeny, isAuthorized, sendingParent, sendingLink]);

	const handleAuth = useCallback(async () => {
		if (request.current.authorizing || request.current.finished || emptyParentApproval) return;
		if (isParentGrant && isParentGrantPending(authUrl)) return;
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
			if (controller.signal.aborted || request.current.finished) {
				if (!request.current.parentSubmitted) return;
				// Delivery continues after dismissal. A QR request may have no error callback.
				if (res.isOk()) {
					await openXSuccess(xCallback);
				} else if (xCallback?.xError) {
					await openXError(xCallback, 'AUTH_FAILED', res.error.message);
				} else {
					showToast({ type: 'error', title: t('auth.parentDeliveryFailed'), description: res.error.message });
				}
				return;
			}
			if (res.isErr()) {
				if (res.error instanceof DeviceAuthError && res.error.code === 'cancelled') return;
				showToast({
					type: 'error',
					title: t('common.error'),
					description: res.error.message,
				});
				if (!(res.error instanceof DeviceAuthError))
					await openXError(xCallback, 'AUTH_FAILED', res.error.message);
				return;
			}
			request.current.finished = true;
			setIsAuthorized(true);
			if (!isParentGrant) publishPasskeyReadyHint({ authUrl, isDeeplink }).catch(() => false);
			syncAuthorizedGrantsAfterAuth({
				pubky,
				dispatch,
				currentCount: authorizedGrantCount,
				isGrantAuth: authDetails.kind === 'signin_grant' || authDetails.kind === 'signup_grant',
			}).then();
			if (xCallback?.xSuccess) {
				await sleep(AUTH_SUCCESS_FADE_DURATION + 300);
				if (!controller.signal.aborted) handleClose();
				await openXSuccess(xCallback);
			}
		} catch (e: unknown) {
			if (controller.signal.aborted || request.current.finished) return;
			const error = e as Error;
			const errorMsg =
				error.message === 'Authentication request timed out'
					? t('auth.timeoutError')
					: error.message || t('confirmAuth.errorOccurred');
			showToast({
				type: 'error',
				title: t('common.error'),
				description: errorMsg,
				autoHide: true,
				durationMs: 20000,
			});
			console.error('Auth error:', error);
			await openXError(xCallback, 'AUTH_ERROR', errorMsg);
		} finally {
			request.current.authorizing = false;
			request.current.linkSubmitted = false;
			if (activeAuth.current === controller) activeAuth.current = null;
			if (!request.current.finished) {
				if (link && ownsApproval) authLink.endApproval(link.requestId);
				setProgress('idle');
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
		isDeeplink,
		xCallback,
		dispatch,
		handleClose,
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

	const Layout = link ? SheetLayout : SheetScreen;
	const content = (
		<Layout
			id="auth"
			title={t(isAuthorized ? 'auth.authorizedTitle' : requestTitle)}
			titleTestID="confirm-auth-title"
			showBottomSafeAreaInset={false}
			showBackButton={!isAuthorized && !authorizing}
			onBackPress={!isAuthorized && !authorizing ? reviewBack : undefined}
			headerRight={
				!isAuthorized && !sendingParent && !sendingLink ? (
					<CircularProgressBar duration={CONFIRM_AUTH_TIMEOUT_MS} size={24} drain />
				) : undefined
			}
		>
			<AuthRequestContent
				compact={!!link}
				view={isAuthorized ? 'success' : requestView}
				pubky={pubky}
				name={pubkyName}
				capabilities={capabilities}
				encryptionApproved={encryptionApproved}
				onEncryptionApprovedChange={setEncryptionApproved}
				isParentGrant={isParentGrant}
				approvalError={emptyParentApproval ? t('auth.parentEmptySelection') : undefined}
				detailsHeader={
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
				}
				relay={authDetails.relay}
				authorizing={authorizing}
				onShowDetails={() => setShowDetails(true)}
				onConfirm={handleAuth}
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
