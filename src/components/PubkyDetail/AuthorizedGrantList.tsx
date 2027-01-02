import React, { Fragment, memo, ReactElement, useCallback, useMemo } from 'react';
import { StyleSheet, TouchableOpacity, View } from 'react-native';
import { useDispatch, useSelector } from 'react-redux';
import { useTranslation } from 'react-i18next';
import Button from '../Button';
import GrantClientId from '../GrantClientId';
import { ChevronRight, Key } from '../../icons';
import { useTypedNavigation } from '../../navigation/hooks';
import { PubkyData } from '../../navigation/types';
import { ActivityIndicator, ThemedView } from '../../theme/components';
import { Text2Xl, TextSmM, TextXsSb } from '../../theme/typography';
import { GrantInfo } from '../../types/pubky';
import { getGrantListSubtitle } from '../../utils/sessionDisplay';
import { groupGrantsByParent } from '../../utils/grantOrder';
import { RootState } from '../../store';
import { getAuthorizedAppCount, getAuthorizedGrantsEntry } from '../../store/selectors/authorizedGrantsSelectors.ts';
import { loadShownApps } from '../../utils/manageInRing.ts';
import { useRefreshOnFocusAndForeground } from '../../hooks/useRefreshOnFocusAndForeground.ts';

type AuthorizedGrantListProps = {
	pubkyData: PubkyData;
};

type AuthorizedGrantRowProps = {
	grant: GrantInfo;
	pubky: string;
	sessionId: string;
};

type AppRowProps = {
	clientId: string;
	subtitle: string;
	subtitleLines?: number;
};

const AppRow = ({ clientId, subtitle, subtitleLines }: AppRowProps): ReactElement => (
	<>
		<ThemedView style={styles.iconBox} colorName="muted">
			<Key />
		</ThemedView>
		<View style={styles.grantText}>
			<GrantClientId value={clientId} compact />
			<TextSmM numberOfLines={subtitleLines}>{subtitle}</TextSmM>
		</View>
	</>
);

const AuthorizedGrantRow = memo(({ grant, pubky, sessionId }: AuthorizedGrantRowProps): ReactElement => {
	const navigation = useTypedNavigation();
	const { t } = useTranslation();

	const handlePress = useCallback(() => {
		navigation.navigate('AuthorizedGrant', { pubky, sessionId, grant });
	}, [grant, navigation, pubky, sessionId]);

	return (
		<TouchableOpacity
			style={styles.grantRow}
			activeOpacity={0.75}
			testID={`AuthorizedGrantRow-${grant.grant_id}`}
			onPress={handlePress}
		>
			<AppRow
				clientId={grant.client_id}
				subtitle={getGrantListSubtitle(t, grant)}
				// The app wrote what a child is allowed, at any length. Everything else is a text of Ring.
				subtitleLines={grant.kind === 'child' ? 2 : undefined}
			/>
			<ChevronRight colorName="foreground" />
		</TouchableOpacity>
	);
});

const AuthorizedGrantList = ({ pubkyData }: AuthorizedGrantListProps): ReactElement | null => {
	const { t } = useTranslation();
	const dispatch = useDispatch();
	const { grants, count, sessionId, status, hasLoaded, enrolled, ...entry } = useSelector((state: RootState) =>
		getAuthorizedGrantsEntry(state, pubkyData.pubky),
	);
	const appCount = useSelector((state: RootState) => getAuthorizedAppCount(state, pubkyData.pubky));
	// Then only what this device approved for Paykit is left to show.
	const isSignedOut = !pubkyData.signedUp;
	const error = isSignedOut ? t('homeservers.signInRequired') : entry.error;
	const loading = status === 'idle' || (status === 'loading' && !hasLoaded);
	const reconciling = status === 'loading' && count > grants.length;
	// After a failure the apps this device approved stay until the Homeserver answers.
	const retrying = status === 'loading' && Boolean(enrolled?.length);
	const showLoading = !isSignedOut && (loading || reconciling || retrying);
	const showError = isSignedOut || status === 'error' || retrying;
	const groups = useMemo(() => groupGrantsByParent(grants), [grants]);

	const loadGrants = useCallback((): void => {
		loadShownApps(pubkyData.pubky, dispatch).catch(() => undefined);
	}, [dispatch, pubkyData.pubky]);

	useRefreshOnFocusAndForeground(loadGrants);

	if (isSignedOut ? !enrolled?.length : !showLoading && !error && (count === 0 || !sessionId)) {
		return null;
	}

	return (
		<View style={styles.container}>
			<View style={styles.titleRow}>
				<Text2Xl>{t('grants.title')}</Text2Xl>
				{!showError && count > 0 && (
					<ThemedView style={styles.countBadge} colorName="pubkyApp">
						<TextXsSb colorName="primaryForeground">{appCount}</TextXsSb>
					</ThemedView>
				)}
			</View>

			{!showLoading && !showError && sessionId ? (
				<View style={styles.list}>
					{groups.map(({ grant, children }, grantIndex) => (
						<Fragment key={grant.grant_id}>
							<AuthorizedGrantRow grant={grant} pubky={pubkyData.pubky} sessionId={sessionId} />
							{children.length > 0 && (
								<View style={styles.children} testID={`GrantChildren-${grant.grant_id}`}>
									{children.map(child => (
										<AuthorizedGrantRow
											key={child.grant_id}
											grant={child}
											pubky={pubkyData.pubky}
											sessionId={sessionId}
										/>
									))}
								</View>
							)}
							{grantIndex < groups.length - 1 && (
								<ThemedView style={styles.grantRowDivider} colorName="border" />
							)}
						</Fragment>
					))}
				</View>
			) : showError && enrolled?.length ? (
				<View style={styles.list}>
					{enrolled.map(clientId => (
						// Which grants use its ID, only the homeserver can tell: nothing to open or revoke until then.
						<View key={clientId} style={styles.grantRow}>
							<AppRow clientId={clientId} subtitle={t('grants.authorized')} />
						</View>
					))}
				</View>
			) : null}

			{showLoading && (
				<View style={styles.statusRow}>
					<ActivityIndicator size="small" />
					<TextSmM>{t('grants.loading')}</TextSmM>
				</View>
			)}
			{!showLoading && error && (
				<View style={styles.errorContainer}>
					<TextSmM>{error}</TextSmM>
					{!isSignedOut && <Button text={t('common.retry')} size="small" onPress={loadGrants} />}
				</View>
			)}
		</View>
	);
};

const styles = StyleSheet.create({
	container: {
		marginTop: 24,
		paddingBottom: 24,
	},
	titleRow: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 12,
		marginBottom: 16,
	},
	countBadge: {
		minWidth: 24,
		height: 20,
		paddingHorizontal: 10,
		borderRadius: 8,
		alignItems: 'center',
		justifyContent: 'center',
	},
	statusRow: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 12,
	},
	errorContainer: {
		alignItems: 'flex-start',
		gap: 12,
	},
	list: {
		gap: 16,
	},
	children: {
		gap: 16,
		marginStart: 24,
	},
	grantRow: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 12,
	},
	grantRowDivider: {
		height: 1,
	},
	iconBox: {
		width: 48,
		height: 48,
		borderRadius: 8,
		alignItems: 'center',
		justifyContent: 'center',
	},
	grantText: {
		flex: 1,
	},
});

export default memo(AuthorizedGrantList);
