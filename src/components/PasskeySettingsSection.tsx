import React, { memo, ReactElement, useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Platform, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { TextBaseM, TextSmM, TextXsM } from '../theme/typography';
import Button from './Button.tsx';
import {
	getPasskeyProviderStatus,
	isPasskeyInAppEnableSupported,
	isPasskeyProviderPlatformSupported,
	openPasskeyProviderSettings,
	PasskeyProviderStatus,
	requestEnablePasskeyProvider,
} from '../passkey/native';

const PasskeySettingsSection = (): ReactElement | null => {
	const { t } = useTranslation();
	const [status, setStatus] = useState<PasskeyProviderStatus | null>(null);
	const [requesting, setRequesting] = useState(false);
	const mountedRef = useRef(true);

	const refresh = useCallback(async () => {
		const next = await getPasskeyProviderStatus();
		if (mountedRef.current) setStatus(next);
	}, []);

	useEffect(() => {
		mountedRef.current = true;
		refresh();
		const subscription = AppState.addEventListener('change', state => {
			if (state === 'active') refresh();
		});
		return () => {
			mountedRef.current = false;
			subscription.remove();
		};
	}, [refresh]);

	const handlePress = useCallback(async () => {
		if (requesting) return;
		if (Platform.OS !== 'ios' || status?.enabled === true) {
			await openPasskeyProviderSettings();
			await refresh();
			return;
		}
		setRequesting(true);
		try {
			const result = await requestEnablePasskeyProvider();
			if (result.enabled !== null && mountedRef.current) {
				setStatus(prev => (prev ? { ...prev, enabled: result.enabled } : prev));
			}
			await refresh();
		} finally {
			if (mountedRef.current) setRequesting(false);
		}
	}, [refresh, requesting, status?.enabled]);

	if (!isPasskeyProviderPlatformSupported() || !status?.supported) return null;

	const statusText =
		status.enabled === true
			? t('passkey.settings.enabled')
			: status.enabled === false
				? t('passkey.settings.disabled')
				: t(Platform.OS === 'android' ? 'passkey.settings.androidHint' : 'passkey.settings.iosHint');

	const canPromptInApp = isPasskeyInAppEnableSupported() && status.enabled !== true;

	return (
		<View testID="PasskeySettingsSection">
			<View style={styles.textSection}>
				<TextXsM>{t('passkey.settings.title')}</TextXsM>
				<TextBaseM style={styles.description}>{t('passkey.settings.description')}</TextBaseM>
				<TextSmM style={styles.description}>{statusText}</TextSmM>
				{Platform.OS === 'ios' && !status.prfSupported && (
					<TextSmM style={styles.description}>{t('passkey.settings.iosPrfMissing')}</TextSmM>
				)}
			</View>
			<Button
				text={t(canPromptInApp ? 'passkey.settings.enable' : 'passkey.settings.open')}
				variant="dark"
				disabled={requesting}
				testID="PasskeyProviderSettingsButton"
				onPress={handlePress}
			/>
		</View>
	);
};

const styles = StyleSheet.create({
	textSection: { marginBottom: 24 },
	description: { marginTop: 10 },
});

export default memo(PasskeySettingsSection);
