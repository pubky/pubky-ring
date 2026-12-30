import React, { memo, ReactElement, useCallback, useEffect, useMemo } from 'react';
import { StyleSheet, View, TouchableOpacity, ScrollView, useWindowDimensions } from 'react-native';
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp, NativeStackScreenProps } from '@react-navigation/native-stack';
import { showToast } from '../utils/toast';
import { hideSheet } from '../sheets/sheetNavigation.tsx';
import { useDispatch, useSelector } from 'react-redux';
import { FlashList } from '@shopify/flash-list';
import PubkyCard from '../components/PubkyCard.tsx';
import { getAuthorizablePubkys } from '../store/selectors/pubkySelectors.ts';
import { setDeepLink } from '../store/slices/pubkysSlice.ts';
import { Pubky } from '../types/pubky.ts';
import { useTranslation } from 'react-i18next';
import { InputAction, parseInput } from '../utils/inputParser';
import Button from '../components/Button.tsx';
import { SheetScreen } from '../components/Sheet.tsx';
import { TextBaseM } from '../theme/typography.ts';
import type { AuthStackParamList } from '../sheets/types.ts';
import { canSkipAuthReview, createConfirmAuthPayload } from '../utils/actions/authAction.ts';
import { beginAuthReview } from '../utils/authReview';
import { routeInputWithContext } from '../utils/inputHandlerUtils.ts';
import { getPubkyDisplayName } from '../utils/pubkyNames.ts';

type PubkyItem = { key: string; value: Pubky };
type SelectPubkyNavigation = NativeStackNavigationProp<AuthStackParamList, 'SelectPubky'>;

const PubkyRow = memo(
	({
		index,
		item,
		onPress,
	}: {
		index: number;
		item: PubkyItem;
		onPress: (key: string) => void;
	}): ReactElement => (
		<TouchableOpacity
			style={styles.card}
			testID={`SelectPubkyRow-${index}`}
			onPress={() => onPress(item.key)}
		>
			<PubkyCard publicKey={item.key} name={getPubkyDisplayName(item.value)} showChevron={true} />
		</TouchableOpacity>
	),
);

const SelectPubky = ({ route }: NativeStackScreenProps<AuthStackParamList, 'SelectPubky'>): ReactElement => {
	const { t } = useTranslation();
	const navigation = useNavigation<SelectPubkyNavigation>();
	const { deepLink, source } = route.params;
	const dispatch = useDispatch();

	const clearDeepLink = useCallback((): void => {
		dispatch(setDeepLink(''));
	}, [dispatch]);

	useEffect(() => {
		return () => {
			if (source === 'deeplink') {
				clearDeepLink();
			}
		};
	}, [clearDeepLink, source]);

	const closeSheet = useCallback((): void => {
		clearDeepLink();
		hideSheet('auth');
	}, [clearDeepLink]);

	const onPubkyPress = useCallback(
		async (pubky: string) => {
			const isCurrent = beginAuthReview(navigation.isFocused);
			const parsed = await parseInput(deepLink, source);
			if (!isCurrent()) return;

			if (parsed.action === InputAction.Auth && parsed.data.action === InputAction.Auth) {
				if (canSkipAuthReview(parsed.data.params.kind, parsed.data.rawUrl)) {
					hideSheet('auth');
					await routeInputWithContext(parsed, pubky, source, dispatch);
					return;
				}

				const payload = await createConfirmAuthPayload({
					data: parsed.data,
					pubky,
					isDeeplink: source === 'deeplink',
				});
				if (!isCurrent()) return;

				if (payload.isErr()) {
					showToast({
						type: 'error',
						title: t('common.error'),
						description: payload.error.message,
					});
					return;
				}

				navigation.navigate('ConfirmAuth', payload.value);
				dispatch(setDeepLink(''));
				return;
			}

			hideSheet('auth');
			await routeInputWithContext(parsed, pubky, source, dispatch);
		},
		[deepLink, dispatch, navigation, source, t],
	);

	return (
		<SheetScreen id="auth" title={t('pubky.selectPubky')}>
			<SelectPubkyContent onPubkyPress={onPubkyPress} onCancel={closeSheet} />
		</SheetScreen>
	);
};

export const SelectPubkyContent = ({
	compact = false,
	onPubkyPress,
	onCancel,
}: {
	compact?: boolean;
	onPubkyPress: (pubky: string) => void;
	onCancel: () => void;
}): ReactElement => {
	const { t } = useTranslation();
	const pubkys = useSelector(getAuthorizablePubkys);
	const { height, fontScale } = useWindowDimensions();
	const scrollAll = compact && (height < 520 || fontScale > 1.3);
	const pubkyArray: PubkyItem[] = useMemo(() => {
		return Object.entries(pubkys).map(([key, value]) => ({ key, value }));
	}, [pubkys]);

	const message = useMemo(() => {
		return pubkyArray.length > 0 ? t('pubky.selectPubkyMessage') : t('pubky.noPubkysAvailable');
	}, [pubkyArray.length, t]);

	const renderItem = useCallback(
		(info: { item: PubkyItem; index: number }): ReactElement => (
			<PubkyRow index={info.index} item={info.item} onPress={onPubkyPress} />
		),
		[onPubkyPress],
	);

	const keyExtractor = useCallback((item: PubkyItem): string => item.key, []);
	const intro = <TextBaseM style={styles.intro}>{message}</TextBaseM>;
	const cancel = (
		<View style={styles.buttonContainer}>
			<Button size="large" text={t('common.cancel')} onPress={onCancel} />
		</View>
	);

	return (
		<>
			{!scrollAll && intro}
			<View style={styles.listContainer}>
				<FlashList<PubkyItem>
					data={pubkyArray}
					ListHeaderComponent={scrollAll ? intro : null}
					ListFooterComponent={scrollAll ? cancel : null}
					renderItem={renderItem}
					renderScrollComponent={ScrollView}
					keyExtractor={keyExtractor}
					showsVerticalScrollIndicator={false}
				/>
			</View>

			{!scrollAll && cancel}
		</>
	);
};

const styles = StyleSheet.create({
	intro: {
		marginBottom: 24,
	},
	listContainer: {
		flex: 1,
	},
	card: {
		marginBottom: 12,
	},
	buttonContainer: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 12,
		marginTop: 'auto',
	},
});

export default memo(SelectPubky);
