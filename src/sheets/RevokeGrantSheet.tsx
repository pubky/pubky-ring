import React, { memo, ReactElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
import { paykitEnrolledApps, revokeAuthorizedGrant, revokeDispatchEnrollments } from '../utils/pubky.ts';
import { getGrantSubtitle } from '../utils/sessionDisplay.ts';
import { hideSheet } from './sheetNavigation.tsx';
import { useDispatch, useSelector, useStore } from 'react-redux';
import type { RootState } from '../types';
import { getAuthorizedGrantsEntry } from '../store/selectors/authorizedGrantsSelectors';
import { getErrorMessage } from '../utils/errorHandler';
import { removeAuthorizedGrant, type AuthorizedGrantsEntry } from '../store/slices/authorizedGrantsSlice.ts';
import { refreshAuthorizedGrants } from '../utils/authorizedGrants.ts';

const hasGrant = (entry: AuthorizedGrantsEntry, sessionId: string, grantId: string): boolean =>
	entry.status === 'success' &&
	entry.sessionId === sessionId &&
	entry.grants.some(item => item.grant_id === grantId);

const RevokeGrantSheet = ({
	route,
}: NativeStackScreenProps<RootStackParamList, 'RevokeGrantSheet'>): ReactElement => {
	const { t } = useTranslation();
	const dispatch = useDispatch();
	const store = useStore<RootState>();
	const navigation = useTypedNavigation();
	const { pubky, sessionId, grant } = route.params;
	const [isRevoking, setIsRevoking] = useState(false);
	const [failure, setFailure] = useState('');
	const inFlight = useRef(false);
	const entry = useSelector((state: RootState) => getAuthorizedGrantsEntry(state, pubky));
	const canRevoke = hasGrant(entry, sessionId, grant.grant_id);
	const isParent = grant.kind === 'parent';
	const message = isParent
		? 'grants.revokeParent'
		: grant.kind === 'child'
			? 'grants.revokeChild'
			: 'grants.revokeConfirm';
	const children = useMemo(
		() =>
			isParent && canRevoke
				? entry.grants.filter(child => child.kind === 'child' && child.parent_id === grant.grant_id)
				: [],
		[canRevoke, entry, grant.grant_id, isParent],
	);
	// Paykit enrollments are kept by client ID, which apps report themselves: one another
	// remaining grant still uses keeps its Paykit access.
	const clientIds = useMemo(() => {
		const revoked = new Set([grant.grant_id, ...children.map(child => child.grant_id)]);
		const kept = new Set(
			entry.status === 'success'
				? entry.grants.filter(item => !revoked.has(item.grant_id)).map(item => item.client_id)
				: [],
		);
		return [grant.client_id, ...children.map(child => child.client_id)].filter(id => !kept.has(id));
	}, [children, entry, grant.client_id, grant.grant_id]);
	// Revoking Paykit can't be undone: the app enrolls again only with new keys.
	// Unknown until checked for these apps: confirming waits, so the warning is never skipped.
	const checkKey = `${pubky}\n${clientIds.join('\n')}`;
	const [checked, setChecked] = useState<{ key: string; warn: boolean }>();
	const paykit = checked?.key === checkKey ? checked.warn : undefined;
	useEffect(() => {
		let active = true;
		// When Ring can't tell, it warns: the warning must never be skipped for an enrolled app.
		paykitEnrolledApps(pubky, clientIds)
			.then(res => res.isErr() || res.value.length > 0)
			.catch(() => true)
			.then(warn => {
				if (active) setChecked({ key: checkKey, warn });
			});
		return () => {
			active = false;
		};
	}, [checkKey, clientIds, pubky]);
	const unavailableMessage = entry.status === 'loading' ? 'grants.loading' : 'grants.listChanged';

	usePreventRemove(isRevoking, ({ data }) => {
		// The success pop can run before React renders isRevoking = false.
		if (!inFlight.current) navigation.dispatch(data.action);
	});

	const closeSheet = useCallback((): void => {
		hideSheet('revoke-grant');
	}, []);

	const revoke = useCallback(async (): Promise<void> => {
		if (inFlight.current || !canRevoke) return;
		inFlight.current = true;
		const currentEntry = (): AuthorizedGrantsEntry => getAuthorizedGrantsEntry(store.getState(), pubky);
		// Before submission the list must still be the one the user reviewed.
		const isCurrent = (): boolean => currentEntry() === entry;
		setIsRevoking(true);
		setFailure('');
		try {
			// An app this device enrolled in Paykit loses its payment permissions first: its
			// Dispatch certificate stays valid after the Homeserver grant goes.
			if (!isCurrent()) throw new Error(t('grants.listChanged'));
			if (!paykit) {
				// An app enrolled after the sheet checked: show the warning and ask again.
				const now = await paykitEnrolledApps(pubky, clientIds);
				if (now.isErr() || now.value.length > 0) {
					setChecked({ key: checkKey, warn: true });
					return;
				}
			}
			const revokedPaykit = await revokeDispatchEnrollments({ pubky, clientIds, isCurrent });
			if (revokedPaykit.isErr()) throw revokedPaykit.error;
			const result = await revokeAuthorizedGrant({ pubky, sessionId, grantId: grant.grant_id, isCurrent });
			if (result.isErr()) throw result.error;
			// After submission a refresh may have returned the same grant on the same session.
			if (!hasGrant(currentEntry(), sessionId, grant.grant_id)) throw new Error(t('grants.listChanged'));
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
	}, [canRevoke, checkKey, clientIds, dispatch, entry, grant.grant_id, navigation, paykit, pubky, sessionId, store, t]);

	return (
		<Sheet id="revoke-grant" title={t('grants.revoke')} gradientType="brand" showBackButton={false}>
			<ScrollView
				testID="RevokeGrantScrollView"
				style={styles.scroll}
				contentContainerStyle={styles.scrollContent}
			>
				<TextBaseM>{t(canRevoke ? message : unavailableMessage)}</TextBaseM>
				{canRevoke && paykit && <TextSmM testID="RevokeGrantPaykit">{t('grants.revokePaykit')}</TextSmM>}
				{canRevoke && !!failure && (
					<TextSmM accessibilityRole="alert" accessibilityLiveRegion="polite">
						{failure}
					</TextSmM>
				)}

				<Card style={styles.appCard}>
					<ThemedView style={styles.iconBox} colorName="muted">
						<Key />
					</ThemedView>
					<View style={styles.appText}>
						<TextSmM>{t(isParent ? 'auth.holderId' : 'grants.appId')}</TextSmM>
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
				{!isParent && (
					<View style={styles.imageContainer}>
						<Image
							source={require('../images/exclamation-mark.png')}
							style={styles.image}
							resizeMode="contain"
						/>
					</View>
				)}
			</ScrollView>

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
					disabled={!canRevoke || paykit === undefined}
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
