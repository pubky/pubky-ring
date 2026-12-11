import React, { memo, ReactElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BackHandler } from 'react-native';
import { useFocusEffect } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { showToast } from '../utils/toast';
import { useDispatch, useSelector } from 'react-redux';
import { useTranslation } from 'react-i18next';
import { hideSheet } from '../sheets/sheetNavigation.tsx';
import { performAuth } from '../utils/pubky';
import { DeviceAuthError } from '../utils/deviceAuth';
import { sleep } from '../utils/helpers.ts';
import type { RootState } from '../store';
import { getPubkyName } from '../store/selectors/pubkySelectors.ts';
import { getAlwaysShowAuthDetails } from '../store/selectors/settingsSelectors.ts';
import { openXSuccess, openXError, openXCancel } from '../utils/xCallback.ts';
import { SheetScreen } from '../components/Sheet.tsx';
import SafeAreaInset from '../components/SafeAreaInset.tsx';
import CircularProgressBar from '../components/CircularProgressBar.tsx';
import AuthRequestContent, { AUTH_SUCCESS_FADE_DURATION } from '../components/AuthRequestContent.tsx';
import PermissionCard from '../components/PermissionCard.tsx';
import { TextSmM, TextXsM } from '../theme/typography';
import type { AuthStackParamList } from '../sheets/types.ts';
import { syncAuthorizedGrantsAfterAuth } from '../utils/authorizedGrants.ts';
import { getAuthorizedGrantCount } from '../store/selectors/authorizedGrantsSelectors.ts';
import { buildApprovedCapabilities, hasEncryptionCapabilities } from '../utils/authCapabilities.ts';
import { publishPasskeyReadyHint } from '../passkey/readyHint.ts';

const CONFIRM_AUTH_TIMEOUT_MS = 60000;

type Props = NativeStackScreenProps<AuthStackParamList, 'ConfirmAuth'>;

const ConfirmAuthRequest = ({ route, navigation }: Props): ReactElement => {
	const { t } = useTranslation();
	const { pubky, authUrl, authDetails, xCallback, isDeeplink } = route.params;
	const hasParent = authDetails.kind === 'parent_grant';
	const dispatch = useDispatch();
	const alwaysShowDetails = useSelector(getAlwaysShowAuthDetails);
	const [showDetails, setShowDetails] = useState(hasParent || alwaysShowDetails);
	const [authorizing, setAuthorizing] = useState(false);
	const [isAuthorized, setIsAuthorized] = useState(false);
	const [encryptionApproved, setEncryptionApproved] = useState(!hasParent);
	const request = useRef({ authorizing: false, finished: false });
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
	const emptyParentApproval = hasParent && approvedCapabilities.length === 0;

	useFocusEffect(
		useCallback(() => {
			if (hasParent || !showDetails || isAuthorized || authorizing) return;
			const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
				setShowDetails(false);
				return true;
			});
			return () => subscription.remove();
		}, [hasParent, showDetails, isAuthorized, authorizing]),
	);

	const handleClose = useCallback(() => {
		activeAuth.current?.abort();
		hideSheet('auth');
	}, []);
	const handleDeny = useCallback(() => {
		if (!request.current.finished) {
			request.current.finished = true;
			openXCancel(xCallback);
		}
		handleClose();
	}, [request, xCallback, handleClose]);

	useEffect(
		() =>
			navigation.getParent()?.addListener('beforeRemove', () => {
				if (!request.current.finished) {
					activeAuth.current?.abort();
					request.current.finished = true;
					openXCancel(xCallback);
				}
			}),
		[navigation, xCallback],
	);

	useEffect(() => {
		if (isAuthorized) return;
		const timeout = setTimeout(handleDeny, CONFIRM_AUTH_TIMEOUT_MS);
		return () => clearTimeout(timeout);
	}, [handleDeny, isAuthorized]);

	const handleAuth = useCallback(async () => {
		if (request.current.authorizing || request.current.finished || emptyParentApproval) return;
		request.current.authorizing = true;
		const controller = new AbortController();
		activeAuth.current = controller;
		setAuthorizing(true);
		try {
			const approval =
				hasParent || hasEncryption
					? approvedCapabilities.map(({ path, permission }) => `${path}:${permission}`).join(',')
					: undefined;
			const res = await performAuth({
				pubky,
				authUrl,
				dispatch,
				approvedCapabilities: approval,
				isParentGrant: hasParent,
				signal: controller.signal,
			});
			if (controller.signal.aborted || request.current.finished) return;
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
			if (!hasParent) publishPasskeyReadyHint({ authUrl, isDeeplink }).catch(() => false);
			syncAuthorizedGrantsAfterAuth({
				pubky,
				dispatch,
				currentCount: authorizedGrantCount,
				isGrantAuth: authDetails.kind === 'signin_grant' || authDetails.kind === 'signup_grant',
			}).then();
			if (xCallback?.xSuccess) {
				await sleep(AUTH_SUCCESS_FADE_DURATION + 300);
				handleClose();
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
			if (activeAuth.current === controller) activeAuth.current = null;
			if (!request.current.finished) setAuthorizing(false);
		}
	}, [
		approvedCapabilities,
		authDetails.kind,
		authUrl,
		authorizedGrantCount,
		hasEncryption,
		hasParent,
		emptyParentApproval,
		isDeeplink,
		xCallback,
		dispatch,
		handleClose,
		pubky,
		t,
		request,
	]);

	const requestTitle = hasParent ? 'auth.authorizeParent' : 'auth.authorize';
	const requestView = showDetails ? 'details' : 'basic';
	const onDetailsBack = hasParent ? handleDeny : () => setShowDetails(false);

	return (
		<SheetScreen
			id="auth"
			title={t(isAuthorized ? 'auth.authorizedTitle' : requestTitle)}
			titleTestID="confirm-auth-title"
			showBottomSafeAreaInset={false}
			showBackButton={!isAuthorized && !authorizing}
			onBackPress={showDetails ? onDetailsBack : undefined}
			headerRight={
				!isAuthorized ? <CircularProgressBar duration={CONFIRM_AUTH_TIMEOUT_MS} size={24} drain /> : undefined
			}
		>
			<AuthRequestContent
				view={isAuthorized ? 'success' : requestView}
				pubky={pubky}
				name={pubkyName}
				capabilities={capabilities}
				encryptionApproved={encryptionApproved}
				onEncryptionApprovedChange={setEncryptionApproved}
				keySharingNotice={
					hasParent && hasEncryption
						? t('auth.parentEncryption', {
								holder: authDetails.client_id,
								scopes: capabilities
									.filter(cap => cap.permission.includes('e'))
									.map(cap => cap.path)
									.join(', '),
							})
						: undefined
				}
				approvalError={emptyParentApproval ? t('auth.parentEmptySelection') : undefined}
				detailsHeader={
					hasParent && (
						<PermissionCard testID="ParentGrantHolder">
							<TextXsM>{t('auth.requestedBy')}</TextXsM>
							<TextSmM colorName="foreground" selectable>
								{authDetails.client_id}
							</TextSmM>
							<TextSmM selectable>{authDetails.client_public_key}</TextSmM>
							<TextSmM>{t('auth.parentDelegation', { holder: authDetails.client_id })}</TextSmM>
						</PermissionCard>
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
		</SheetScreen>
	);
};

// Reset consent state when the request or selected identity changes.
const ConfirmAuth = (props: Props): ReactElement => (
	<ConfirmAuthRequest key={`${props.route.params.pubky}:${props.route.params.authUrl}`} {...props} />
);

export default memo(ConfirmAuth);
