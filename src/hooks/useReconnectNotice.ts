import { useCallback } from 'react';
import { useNavigation } from '@react-navigation/native';
import { useSelector } from 'react-redux';
import type { RootState } from '../store';
import { getAllPubkys } from '../store/selectors/pubkySelectors.ts';
import { hasUntoldReconnects, tellReconnects } from '../utils/manageInRing.ts';
import { useRefreshOnFocusAndForeground } from './useRefreshOnFocusAndForeground.ts';

/** While the screen that uses this is open: says once which apps a lost account didn't keep. */
export const useReconnectNotice = (): void => {
	const navigation = useNavigation();
	const hasUntold = useSelector((state: RootState) => hasUntoldReconnects(getAllPubkys(state)));
	const tell = useCallback((): void => {
		if (hasUntold && navigation.isFocused()) tellReconnects();
	}, [hasUntold, navigation]);
	useRefreshOnFocusAndForeground(tell);
};
