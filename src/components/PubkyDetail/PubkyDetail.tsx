import React, { memo, ReactElement, useCallback, useState } from 'react';
import { RefreshControl, ScrollView, StyleSheet } from 'react-native';
import PubkyDetailCard from './PubkyDetailCard';
import AuthorizedGrantList from './AuthorizedGrantList';
import { PubkyData } from '../../navigation/types.ts';
import { showBackupSheet } from '../../utils/sheetHelpers.ts';
import { showSheet } from '../../sheets/sheetNavigation.tsx';
import { canManagePubkyGrants } from '../../store/selectors/pubkySelectors.ts';
import { HEADER_HEIGHT } from '../AppHeader.tsx';
import SafeAreaInset from '../SafeAreaInset.tsx';

export interface PubkyDetailProps {
	pubkyData: PubkyData;
	onQRPress: () => Promise<void>;
	onRefresh?: () => Promise<void>;
}

export const PubkyDetail = ({ pubkyData, onQRPress, onRefresh }: PubkyDetailProps): ReactElement => {
	const { pubky } = pubkyData;
	const showAuthorizedApps = canManagePubkyGrants(pubkyData);
	const [refreshing, setRefreshing] = useState(false);

	const handleDelete = useCallback(() => {
		showSheet('delete-pubky', { pubky });
	}, [pubky]);

	const handleBackup = useCallback(async () => {
		await showBackupSheet({ pubky, backupPreference: pubkyData.backupPreference });
	}, [pubky, pubkyData.backupPreference]);

	const handleRefresh = useCallback(async () => {
		if (!onRefresh) {
			return;
		}
		setRefreshing(true);
		try {
			await onRefresh();
		} finally {
			setRefreshing(false);
		}
	}, [onRefresh]);

	return (
		<ScrollView
			contentContainerStyle={styles.scrollContent}
			refreshControl={
				onRefresh ? <RefreshControl refreshing={refreshing} onRefresh={handleRefresh} /> : undefined
			}
		>
			<PubkyDetailCard
				pubky={pubky}
				pubkyData={pubkyData}
				onQRPress={onQRPress}
				onDelete={handleDelete}
				onBackup={handleBackup}
			/>
			{showAuthorizedApps && <AuthorizedGrantList pubkyData={pubkyData} />}
			<SafeAreaInset edge="bottom" />
		</ScrollView>
	);
};

const styles = StyleSheet.create({
	scrollContent: {
		paddingTop: HEADER_HEIGHT + 24,
		paddingHorizontal: 24,
	},
});

export default memo(PubkyDetail);
