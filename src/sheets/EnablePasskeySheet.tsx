import React, { memo, ReactElement, useCallback, useEffect, useRef, useState } from 'react';
import { Image, LayoutChangeEvent, StyleSheet, View } from 'react-native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useTranslation } from 'react-i18next';
import { useDispatch } from 'react-redux';
import Sheet from '../components/Sheet.tsx';
import Button from '../components/Button.tsx';
import { Text5Xl, TextBaseM } from '../theme/typography.ts';
import type { RootStackParamList } from '../navigation/types.ts';
import { hideSheet } from './sheetNavigation.tsx';
import { routeInputWithContext, showAuthPubkySelection } from '../utils/inputHandlerUtils.ts';
import { getAutoAuthFromStore } from '../utils/store-helpers.ts';
import { enablePasskeyProvider } from '../passkey/native.ts';
import { markPasskeyEnablePromptSeen, waitForReturnFromSettings } from '../passkey/enablePrompt.ts';

const padlockImage = require('../images/passkey-padlock.png');
const PADLOCK_MAX_FRAME_SIZE = 200;
// Matches Figma's -9.52% inset on all four sides inside the clipping frame (1 + 2 * 0.0952).
const PADLOCK_IMAGE_SCALE = 1.1904;

const EnablePasskeySheet = ({
	navigation,
	route,
}: NativeStackScreenProps<RootStackParamList, 'EnablePasskeySheet'>): ReactElement => {
	const { t } = useTranslation();
	const dispatch = useDispatch();
	const { pendingAuth } = route.params;
	const [enabling, setEnabling] = useState(false);
	const [imageAreaSize, setImageAreaSize] = useState<number | null>(null);

	const resolvedRef = useRef(false);
	const enablingRef = useRef(false);
	const continueOnUnmountRef = useRef(false);
	const unmountedRef = useRef(false);
	const settingsWaitAbortRef = useRef<AbortController | null>(null);

	useEffect(() => {
		markPasskeyEnablePromptSeen();
	}, []);

	const continuePendingAuth = useCallback(async (): Promise<void> => {
		const { parsedInput, pubky } = pendingAuth;
		if (!pubky) {
			showAuthPubkySelection(parsedInput, 'deeplink');
			return;
		}
		if (getAutoAuthFromStore()) {
			hideSheet('enable-passkey');
		}
		await routeInputWithContext(parsedInput, pubky, 'deeplink', dispatch);
		// No-op when AuthSheet already replaced this sheet; closes it on error or auto-auth.
		hideSheet('enable-passkey');
	}, [dispatch, pendingAuth]);

	const continuePendingAuthRef = useRef(continuePendingAuth);
	useEffect(() => {
		continuePendingAuthRef.current = continuePendingAuth;
	}, [continuePendingAuth]);

	useEffect(() => {
		const unsubscribe = navigation.addListener('beforeRemove', event => {
			if (resolvedRef.current) return;
			// A root RESET means another sheet (e.g. a newer deeplink) explicitly replaced us.
			if (event.data.action.type === 'RESET') {
				resolvedRef.current = true;
				return;
			}
			resolvedRef.current = true;
			continueOnUnmountRef.current = true;
		});

		return () => {
			unsubscribe();
			unmountedRef.current = true;
			settingsWaitAbortRef.current?.abort();
			if (continueOnUnmountRef.current) {
				continuePendingAuthRef.current().catch(error => {
					console.warn('Failed to resume pending auth after passkey sheet dismissal', error);
				});
			}
		};
	}, [navigation]);

	const handleCancel = useCallback((): void => {
		if (resolvedRef.current || enablingRef.current) return;
		resolvedRef.current = true;
		continuePendingAuth().catch(error => {
			console.warn('Failed to resume pending auth after cancelling passkey sheet', error);
		});
	}, [continuePendingAuth]);

	const handleEnable = useCallback(async (): Promise<void> => {
		if (resolvedRef.current || enablingRef.current) return;
		enablingRef.current = true;
		setEnabling(true);
		const abortController = new AbortController();
		settingsWaitAbortRef.current = abortController;

		try {
			const result = await enablePasskeyProvider();
			if (result.openedSettings && !unmountedRef.current && !resolvedRef.current) {
				await waitForReturnFromSettings({ signal: abortController.signal });
			}
		} catch (error) {
			console.warn('Failed to enable passkey provider from prompt sheet', error);
		} finally {
			enablingRef.current = false;
			if (!unmountedRef.current) {
				setEnabling(false);
			}
		}

		if (unmountedRef.current || resolvedRef.current) return;
		resolvedRef.current = true;
		await continuePendingAuth();
	}, [continuePendingAuth]);

	const handleImageAreaLayout = useCallback((event: LayoutChangeEvent): void => {
		const { width, height } = event.nativeEvent.layout;
		const nextSize = Math.floor(Math.min(width, height));
		setImageAreaSize(prev => (prev === nextSize ? prev : nextSize));
	}, []);

	const frameSize =
		imageAreaSize === null
			? PADLOCK_MAX_FRAME_SIZE
			: Math.min(PADLOCK_MAX_FRAME_SIZE, Math.max(0, imageAreaSize));
	const imageSize = Math.round(frameSize * PADLOCK_IMAGE_SCALE * 100) / 100;

	return (
		<Sheet
			id="enable-passkey"
			title={t('passkey.prompt.title')}
			titleTestID="EnablePasskeyTitle"
			gradientType="brand"
			showBackButton={false}
		>
			<View style={styles.body}>
				<View style={styles.textBlock}>
					<Text5Xl maxFontSizeMultiplier={1.25}>{t('passkey.prompt.headline')}</Text5Xl>
					<TextBaseM>{t('passkey.prompt.description')}</TextBaseM>
				</View>

				<View
					style={styles.imageContainer}
					testID="EnablePasskeyImageContainer"
					onLayout={handleImageAreaLayout}
				>
					<View
						style={[styles.imageFrame, { width: frameSize, height: frameSize }]}
						testID="EnablePasskeyPadlockFrame"
					>
						<Image
							source={padlockImage}
							style={{ width: imageSize, height: imageSize }}
							resizeMode="cover"
							testID="EnablePasskeyPadlockImage"
						/>
					</View>
				</View>

				<View style={styles.buttonRow}>
					<Button
						text={t('common.cancel')}
						size="large"
						variant="outline"
						disabled={enabling}
						testID="EnablePasskeyCancelButton"
						onPress={handleCancel}
					/>
					<Button
						text={t('passkey.prompt.enable')}
						size="large"
						variant="secondary"
						disabled={enabling}
						testID="EnablePasskeyConfirmButton"
						onPress={handleEnable}
					/>
				</View>
			</View>
		</Sheet>
	);
};

const styles = StyleSheet.create({
	body: {
		flex: 1,
		gap: 24,
	},
	textBlock: {
		gap: 16,
	},
	imageContainer: {
		flex: 1,
		minHeight: 0,
		alignItems: 'center',
		justifyContent: 'center',
	},
	imageFrame: {
		overflow: 'hidden',
		alignItems: 'center',
		justifyContent: 'center',
	},
	buttonRow: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 12,
	},
});

export default memo(EnablePasskeySheet);
