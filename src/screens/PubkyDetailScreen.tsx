import React, { memo, ReactElement, useCallback, useMemo } from 'react';
import { StyleSheet, View } from 'react-native';
import { PubkyData } from '../navigation/types';
import PubkyDetail from '../components/PubkyDetail/PubkyDetail.tsx';
import { useDispatch, useSelector } from 'react-redux';
import { RootState } from '../store';
import { getPubky } from '../store/selectors/pubkySelectors.ts';
import AppHeader from '../components/AppHeader.tsx';
import HeaderNavButton from '../components/HeaderNavButton.tsx';
import { useTypedRoute } from '../navigation/hooks';
import { Pencil } from '../icons/index.ts';
import { showSheet } from '../sheets/sheetNavigation.tsx';
import { useRefreshOnFocusAndForeground } from '../hooks/useRefreshOnFocusAndForeground.ts';
import { refreshProfileAvatar } from '../utils/profileAvatar.ts';

const PubkyDetailScreen = (): ReactElement => {
	const dispatch = useDispatch();
	const route = useTypedRoute<'PubkyDetail'>();
	const { pubky } = route.params;
	const data = useSelector((state: RootState) => getPubky(state, pubky));

	const pubkyData = useMemo<PubkyData | undefined>(() => {
		if (!data) return undefined;
		return { ...data, pubky };
	}, [data, pubky]);

	const refreshAvatar = useCallback(async (): Promise<void> => {
		if (!data?.signedUp) {
			return;
		}
		await refreshProfileAvatar({ pubky, dispatch, force: true });
	}, [data?.signedUp, dispatch, pubky]);

	useRefreshOnFocusAndForeground(() => {
		refreshAvatar().then();
	});

	const onRightButtonPress = useCallback(() => {
		showSheet('edit-pubky', { pubky });
	}, [pubky]);

	const handleQRPress = useCallback(async (): Promise<void> => {
		showSheet('auth', {
			screen: 'Scanner',
			params: { pubky },
		});
	}, [pubky]);

	const rightButton = (
		<HeaderNavButton testID="PubkyDetailEditButton" onPress={onRightButtonPress}>
			<Pencil size={20} />
		</HeaderNavButton>
	);

	if (!pubkyData) {
		return <View style={styles.container} />;
	}

	return (
		<View style={styles.container}>
			<AppHeader rightButton={rightButton} />
			<PubkyDetail pubkyData={pubkyData} onQRPress={handleQRPress} onRefresh={refreshAvatar} />
		</View>
	);
};

const styles = StyleSheet.create({
	container: {
		flex: 1,
	},
});

export default memo(PubkyDetailScreen);
