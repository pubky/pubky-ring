import React, { memo, ReactElement, useCallback, useMemo } from 'react';
import { StyleSheet, View } from 'react-native';
import LinearGradient from 'react-native-linear-gradient';
import { useDispatch, useSelector, shallowEqual } from 'react-redux';
import EmptyState from '../components/EmptyState';
import { Pubky, TPubkys } from '../types/pubky';
import Button from '../components/Button';
import { reorderPubkys } from '../store/slices/pubkysSlice.ts';
import PubkyBox from '../components/PubkyBox.tsx';
import DraggableFlatList, { ScaleDecorator, RenderItemParams } from 'react-native-draggable-flatlist';
import { canManagePubkyGrants, getHomeScreenData } from '../store/selectors/pubkySelectors.ts';
import HomeHeader from '../components/HomeHeader';
import { RootState } from '../store';
import { useTranslation } from 'react-i18next';
import { HEADER_HEIGHT } from '../components/AppHeader.tsx';
import SafeAreaView from '../components/SafeAreaView.tsx';
import SafeAreaInset from '../components/SafeAreaInset.tsx';
import { Plus } from '../icons/index.ts';
import LegacySunsetBanner from '../components/LegacySunsetBanner.tsx';
import { useReplacementRelease } from '../hooks/useReplacementRelease.ts';
import { showSheet } from '../sheets/sheetNavigation.tsx';
import ExternalPubkyBox from '../components/ExternalPubkyBox.tsx';
import { useExternalPubkys } from '../hooks/useExternalPubkys.ts';
import { getAuthorizedGrantCount } from '../store/selectors/authorizedGrantsSelectors.ts';
import { refreshAuthorizedGrants } from '../utils/authorizedGrants.ts';
import { refreshProfileAvatar } from '../utils/profileAvatar.ts';
import { useRefreshOnFocusAndForeground } from '../hooks/useRefreshOnFocusAndForeground.ts';

// Extract gradient props to constants to prevent unnecessary re-renders
const FADE_GRADIENT_COLORS = ['rgba(0, 0, 0, 0)', 'rgba(0, 0, 0, 1)'];
const GRADIENT_START = { x: 0, y: 0 };
const GRADIENT_END = { x: 0, y: 1 };

const PubkyItem = memo(
	({
		item,
		drag,
		isActive,
		index,
		loading = false,
	}: {
		item: { key: string; value: Pubky };
		drag: () => void;
		isActive: boolean;
		index: number;
		loading?: boolean;
	}) => {
		const storedAuthorizedAppsCount = useSelector((state: RootState) =>
			getAuthorizedGrantCount(state, item.key),
		);
		const authorizedAppsCount = canManagePubkyGrants(item.value) ? storedAuthorizedAppsCount : 0;

		return (
			<ScaleDecorator>
				<PubkyBox
					pubky={item.key}
					pubkyData={item.value}
					grantCount={authorizedAppsCount}
					index={index}
					onLongPress={drag}
					disabled={isActive}
					loading={loading}
				/>
			</ScaleDecorator>
		);
	},
);

const ListFooter = memo(() => {
	const { t } = useTranslation();

	return (
		<View style={styles.listFooterContainer}>
			<Button
				style={styles.listFooterButton}
				text={t('home.addPubky')}
				size="large"
				icon={<Plus />}
				testID="AddPubkyButton"
				onPress={() => showSheet('add-pubky')}
			/>
		</View>
	);
});

const HomeScreen = (): ReactElement => {
	const dispatch = useDispatch();
	const { pubkyArray } = useSelector(getHomeScreenData, shallowEqual);
	const pubkysProcessing = useSelector((state: RootState) => state.pubky.processing, shallowEqual);
	const { replacementRelease } = useReplacementRelease();
	const externalPubkys = useExternalPubkys();

	const refreshHomeData = useCallback(() => {
		pubkyArray.forEach(({ key: pubky, value }) => {
			if (canManagePubkyGrants(value)) {
				refreshAuthorizedGrants({ pubky, dispatch, forceReload: true }).then();
			}
			if (value.signedUp) {
				refreshProfileAvatar({ pubky, dispatch }).then();
			}
		});
		externalPubkys.forEach(({ pubky }) => {
			refreshProfileAvatar({ pubky, external: true }).then();
		});
	}, [dispatch, externalPubkys, pubkyArray]);

	useRefreshOnFocusAndForeground(refreshHomeData);

	const handleDragEnd = useCallback(
		({ data }: { data: { key: string; value: Pubky }[] }) => {
			if (!data) {
				return;
			}
			const newPubkys: TPubkys = {};
			data.forEach(({ key, value }) => {
				newPubkys[key] = value;
			});
			dispatch(reorderPubkys(newPubkys));
		},
		[dispatch],
	);

	const renderItem = useCallback(
		({ item, drag, getIndex, isActive }: RenderItemParams<{ key: string; value: Pubky }>) => {
			const index = getIndex() ?? 0;
			return (
				<PubkyItem
					item={item}
					drag={drag}
					isActive={isActive}
					index={index}
					loading={pubkysProcessing[item.key]}
				/>
			);
		},
		[pubkysProcessing],
	);

	const keyExtractor = useCallback(
		(item: { key: string; value: Pubky }, index: number) => `${item.key}-${index}`,
		[],
	);

	const hasPubkys = useMemo(() => {
		return pubkyArray.length > 0;
	}, [pubkyArray.length]);

	const showSunsetDetails = useCallback(() => {
		if (!replacementRelease) return;

		showSheet('legacy-sunset', {
			apkUrl: replacementRelease.apkUrl,
		});
	}, [replacementRelease]);

	const externalPubkyCards = externalPubkys.map(({ pubky, sourceApp }) => (
		<ExternalPubkyBox key={pubky} pubky={pubky} sourceApp={sourceApp} index={pubkyArray.length} />
	));

	const sunsetBanner = replacementRelease ? <LegacySunsetBanner onPress={showSunsetDetails} /> : undefined;

	if (!hasPubkys) {
		return (
			<SafeAreaView style={styles.container} edges={['bottom']}>
				<HomeHeader />
				<View style={styles.emptyStateBanner}>{sunsetBanner}</View>
				<EmptyState />
				{externalPubkyCards.length > 0 && <View style={styles.emptyStateCards}>{externalPubkyCards}</View>}
				<View>
					<ListFooter />
				</View>
			</SafeAreaView>
		);
	}

	return (
		<View style={styles.container}>
			<HomeHeader />
			<DraggableFlatList
				data={pubkyArray}
				onDragEnd={handleDragEnd}
				keyExtractor={keyExtractor}
				renderItem={renderItem}
				ListHeaderComponent={sunsetBanner}
				ListFooterComponent={<>{externalPubkyCards}</>}
				contentContainerStyle={styles.listContent}
				showsVerticalScrollIndicator={false}
				showsHorizontalScrollIndicator={false}
			/>
			{/* Fixed footer */}
			<View style={styles.fixedFooterContainer}>
				<LinearGradient
					style={styles.fadeOverlay}
					colors={FADE_GRADIENT_COLORS}
					start={GRADIENT_START}
					end={GRADIENT_END}
					pointerEvents="none"
				/>
				<ListFooter />
				<SafeAreaInset edge="bottom" />
			</View>
		</View>
	);
};

const styles = StyleSheet.create({
	container: {
		flex: 1,
	},
	listContent: {
		paddingTop: HEADER_HEIGHT + 24,
		paddingBottom: 180,
	},
	emptyStateBanner: {
		paddingTop: HEADER_HEIGHT + 16,
	},
	emptyStateCards: {
		marginBottom: 28,
	},
	fadeOverlay: {
		position: 'absolute',
		top: -100,
		left: 0,
		right: 0,
		height: 100,
		zIndex: 1,
	},
	fixedFooterContainer: {
		position: 'absolute',
		bottom: 0,
		left: 0,
		right: 0,
		backgroundColor: '#000000',
		zIndex: 2,
	},
	listFooterContainer: {
		flexDirection: 'row',
		justifyContent: 'center',
		alignItems: 'center',
		gap: 12,
		paddingHorizontal: 24,
	},
	listFooterButton: {
		flex: 1,
	},
});

export default memo(HomeScreen);
