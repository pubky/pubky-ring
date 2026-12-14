import React, { memo, ReactElement, useCallback, useRef, useState } from 'react';
import { Image, ScrollView, StyleSheet, View } from 'react-native';
import { usePreventRemove } from '@react-navigation/native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useTranslation } from 'react-i18next';
import { showToast } from '../utils/toast';
import Button from '../components/Button.tsx';
import Card from '../components/Card.tsx';
import GrantClientId from '../components/GrantClientId';
import Sheet from '../components/Sheet.tsx';
import { Key } from '../icons/index.ts';
import type { RootStackParamList } from '../navigation/types.ts';
import { useTypedNavigation } from '../navigation/hooks.ts';
import { ThemedView } from '../theme/components.ts';
import { TextBaseM, TextSmM } from '../theme/typography.ts';
import { revokeAuthorizedGrant } from '../utils/pubky.ts';
import { getGrantSubtitle } from '../utils/sessionDisplay.ts';
import { hideSheet } from './sheetNavigation.tsx';
import { useDispatch, useSelector } from 'react-redux';
import type { RootState } from '../types';
import { getAuthorizedGrantsEntry } from '../store/selectors/authorizedGrantsSelectors';
import { getErrorMessage } from '../utils/errorHandler';
import { removeAuthorizedGrant } from '../store/slices/authorizedGrantsSlice.ts';
import { refreshAuthorizedGrants } from '../utils/authorizedGrants.ts';
import type { GrantInfo } from '../types/pubky';

const getRevocationDetails = (grant: GrantInfo, grants: GrantInfo[]) => {
	if (grant.kind === 'parent') {
		return {
			message: 'grants.revokeParent',
			children: grants.filter(child => child.kind === 'child' && child.parent_id === grant.grant_id),
		} as const;
	}
	return {
		message: grant.kind === 'child' ? 'grants.revokeChild' : 'grants.revokeConfirm',
		children: [],
	} as const;
};

const RevokeGrantSheet = ({
	route,
}: NativeStackScreenProps<RootStackParamList, 'RevokeGrantSheet'>): ReactElement => {
	const { t } = useTranslation();
	const dispatch = useDispatch();
	const navigation = useTypedNavigation();
	const { pubky, sessionId, grant } = route.params;
	const [isRevoking, setIsRevoking] = useState(false);
	const [failure, setFailure] = useState('');
	const inFlight = useRef(false);
	const grants = useSelector((state: RootState) => getAuthorizedGrantsEntry(state, pubky).grants);
	const { message, children } = getRevocationDetails(grant, grants);

	usePreventRemove(isRevoking, ({ data }) => {
		// The success pop can run before React renders isRevoking = false.
		if (!inFlight.current) navigation.dispatch(data.action);
	});

	const closeSheet = useCallback((): void => {
		hideSheet('revoke-grant');
	}, []);

	const revoke = useCallback(async (): Promise<void> => {
		if (inFlight.current) return;
		inFlight.current = true;
		setIsRevoking(true);
		setFailure('');
		try {
			const result = await revokeAuthorizedGrant({ pubky, sessionId, grantId: grant.grant_id });
			if (result.isErr()) throw result.error;
		} catch (error) {
			setFailure(getErrorMessage(error, t('grants.revokeFailed')));
			return;
		} finally {
			inFlight.current = false;
			setIsRevoking(false);
		}

		dispatch(removeAuthorizedGrant({ pubky, grantId: grant.grant_id }));
		refreshAuthorizedGrants({ pubky, dispatch, forceReload: true });
		if (navigation.isFocused()) navigation.pop(2);
		showToast({ type: 'success', title: t('grants.revoked'), description: t('grants.revokedDescription') });
	}, [dispatch, grant.grant_id, navigation, pubky, sessionId, t]);

	return (
		<Sheet id="revoke-grant" title={t('grants.revoke')} gradientType="brand" showBackButton={false}>
			<ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent}>
				<TextBaseM>{t(message)}</TextBaseM>

				<Card style={styles.appCard}>
					<ThemedView style={styles.iconBox} colorName="muted">
						<Key />
					</ThemedView>
					<View style={styles.appText}>
						<TextSmM>{t(grant.kind === 'parent' ? 'auth.holderId' : 'grants.appId')}</TextSmM>
						<GrantClientId value={grant.client_id} />
						<TextSmM numberOfLines={1}>{getGrantSubtitle(t, grant)}</TextSmM>
					</View>
				</Card>

				{children.length > 0 && (
					<Card style={styles.childrenCard}>
						<TextSmM>{t('grants.affectedApps')}</TextSmM>
						{children.map(child => (
							<GrantClientId key={child.grant_id} value={child.client_id} />
						))}
					</Card>
				)}
				<TextSmM>{t('grants.keysAfterRevoke')}</TextSmM>
				{grant.kind !== 'parent' && (
					<View style={styles.imageContainer}>
						<Image
							source={require('../images/exclamation-mark.png')}
							style={styles.image}
							resizeMode="contain"
						/>
					</View>
				)}
			</ScrollView>
			{!!failure && (
				<TextSmM accessibilityRole="alert" accessibilityLiveRegion="polite" style={styles.failure}>
					{failure}
				</TextSmM>
			)}

			<View style={styles.buttonContainer}>
				<Button
					text={t('common.cancel')}
					size="large"
					disabled={isRevoking}
					testID="RevokeGrantCancelButton"
					onPress={closeSheet}
				/>
				<Button
					text={t(failure ? 'common.retry' : 'grants.revokeAction')}
					size="large"
					variant="secondary"
					loading={isRevoking}
					testID="RevokeGrantConfirmButton"
					onPress={revoke}
				/>
			</View>
		</Sheet>
	);
};

const styles = StyleSheet.create({
	scroll: { flex: 1 },
	scrollContent: { flexGrow: 1, gap: 12, paddingBottom: 16 },
	failure: { marginVertical: 8 },
	childrenCard: { gap: 8 },
	appCard: {
		minHeight: 96,
		flexDirection: 'row',
		alignItems: 'center',
		gap: 16,
	},
	iconBox: {
		width: 48,
		height: 48,
		borderRadius: 8,
		alignItems: 'center',
		justifyContent: 'center',
	},
	appText: {
		flex: 1,
	},
	imageContainer: {
		flex: 1,
		alignItems: 'center',
		justifyContent: 'center',
	},
	image: {
		width: '100%',
		height: '100%',
		maxWidth: 288,
		maxHeight: 288,
	},
	buttonContainer: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 12,
	},
});

export default memo(RevokeGrantSheet);
