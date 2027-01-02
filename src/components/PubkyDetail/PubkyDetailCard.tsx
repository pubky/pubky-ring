import React, { memo, useCallback, useState } from 'react';
import { PixelRatio, StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { PubkyData } from '../../navigation/types.ts';
import type { DispatchNotice } from '../../types/pubky.ts';
import Button from '../Button.tsx';
import { shareData } from '../../utils/helpers.ts';
import { manageInRing } from '../../utils/manageInRing.ts';
import { showSheet } from '../../sheets/sheetNavigation.tsx';
import PubkyProfile from '../PubkyProfile.tsx';
import { Scan, Share, Shield, Trash } from '../../icons/index.ts';
import { TextSmM } from '../../theme/typography.ts';
import { useDispatch, useSelector } from 'react-redux';
import type { RootState } from '../../types';
import { canPubkyAuthorize, isProcessing } from '../../store/selectors/pubkySelectors.ts';

// Another app or phone manages a pubky of Ring, the Dispatch lost its account, or the signer can't go on: one
// call sets each right.
const MANAGE_NOTICES: (DispatchNotice | undefined)[] = ['other', 'takeover-failed', 'lost', 'restore'];

interface PubkyDetailCardProps {
	pubky: string;
	pubkyData: PubkyData;
	onQRPress: () => Promise<void>;
	onDelete: () => void;
	onBackup: () => void;
}

export const PubkyDetailCard = memo(
	({ pubky, pubkyData, onQRPress, onDelete, onBackup }: PubkyDetailCardProps) => {
		const { t } = useTranslation();
		const dispatch = useDispatch();
		const [fontScale] = useState(PixelRatio.getFontScale());
		const [isQRLoading, setIsQRLoading] = useState(false);
		const processing = useSelector((state: RootState) => isProcessing(state, pubky));

		const pubkyUri = pubky.startsWith('pk:') ? pubky.slice(3) : pubky;
		const onSharePress = useCallback(() => {
			shareData(pubkyUri).then();
		}, [pubkyUri]);

		const canAuthorize = canPubkyAuthorize(pubkyData);

		const handleButtonPress = useCallback(async () => {
			if (!canAuthorize) {
				showSheet('edit-pubky', { pubky });
			} else {
				setIsQRLoading(true);
				try {
					await onQRPress();
				} finally {
					setIsQRLoading(false);
				}
			}
		}, [canAuthorize, onQRPress, pubky]);

		// The app that a pubky was made in manages it, whatever is noted.
		const isExternal = !!pubkyData.sourceApp;
		const canManage = isExternal || MANAGE_NOTICES.includes(pubkyData.dispatchNotice);
		// This Ring may manage the pubky already, so the button says something else.
		const isLost = !isExternal && pubkyData.dispatchNotice === 'lost';
		const isRefused = !isExternal && pubkyData.dispatchNotice === 'restore';
		const isSetUpAgain = isLost || isRefused;
		const handleManagePress = useCallback(() => {
			// Only the button that says so takes the pubky over from another app or phone.
			manageInRing(pubky, dispatch, isSetUpAgain ? 'start' : 'takeOver').then();
		}, [dispatch, isSetUpAgain, pubky]);

		const buttonIcon = canAuthorize ? <Scan /> : undefined;
		const buttonText = canAuthorize ? t('auth.authorize') : t('pubky.setup');

		const showActionIcons = fontScale <= 1;
		const shareIcon = showActionIcons ? <Share /> : undefined;
		const backupIcon = showActionIcons ? <Shield /> : undefined;
		const deleteIcon = showActionIcons ? <Trash /> : undefined;

		return (
			<View style={styles.container}>
				<PubkyProfile
					pubky={pubky}
					pubkyData={pubkyData}
					buttonText={buttonText}
					buttonIcon={buttonIcon}
					isButtonLoading={isQRLoading || processing}
					onButtonPress={handleButtonPress}
				/>

				<View style={styles.actionButtonRow}>
					<Button
						style={styles.actionButton}
						text={t('common.share')}
						variant="dark"
						icon={shareIcon}
						testID="PubkyDetailShareButton"
						onPress={onSharePress}
					/>
					{!pubkyData.sourceApp && (
						<Button
							style={styles.actionButton}
							text={t('backup.backup')}
							variant="dark"
							icon={backupIcon}
							testID="PubkyDetailBackupButton"
							onPress={onBackup}
						/>
					)}
					<Button
						style={styles.actionButton}
						text={t('common.delete')}
						variant="dark"
						icon={deleteIcon}
						testID="PubkyDetailDeleteButton"
						onPress={onDelete}
					/>
				</View>
				{canManage && isSetUpAgain && (
					<TextSmM style={styles.lostText}>
						{t(isLost ? 'manageInRing.lost' : 'auth.dispatchRefused.restore')}
					</TextSmM>
				)}
				{canManage && (
					<Button
						style={styles.manageButton}
						text={t(isSetUpAgain ? 'manageInRing.setUpAgain' : 'manageInRing.action')}
						variant="dark"
						loading={processing}
						testID="PubkyDetailManageInRingButton"
						onPress={handleManagePress}
					/>
				)}
			</View>
		);
	},
);

const styles = StyleSheet.create({
	container: {
		flex: 1,
	},
	actionButtonRow: {
		flexDirection: 'row',
		gap: 12,
		marginTop: 24,
	},
	actionButton: {
		flex: 1,
	},
	lostText: {
		marginTop: 24,
	},
	manageButton: {
		marginTop: 12,
	},
});

export default PubkyDetailCard;
