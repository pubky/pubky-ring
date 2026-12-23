import { useCallback, useRef } from 'react';
import { Alert, AppState } from 'react-native';
import { useNavigation } from '@react-navigation/native';
import { useTranslation } from 'react-i18next';
import { useDispatch } from 'react-redux';
import { getDeepLink } from '../store/selectors/pubkySelectors.ts';
import { findPubkyToAskAbout, manageInRing } from '../utils/manageInRing.ts';
import { getPubkyDataFromStore, getStore, setPubkyDataInStore } from '../utils/store-helpers.ts';
import { useRefreshOnFocusAndForeground } from './useRefreshOnFocusAndForeground.ts';

/**
 * When Ring opens on the screen that uses this: asks once per pubky whether Ring should manage it
 * instead of the Bitkit on this phone.
 */
export const useManageInRingQuestion = (): void => {
	const { t } = useTranslation();
	const dispatch = useDispatch();
	const navigation = useNavigation();
	// One question at a time, from looking for the pubky to the answer.
	const asking = useRef(false);

	const ask = useCallback(async (): Promise<void> => {
		if (asking.current) return;
		asking.current = true;
		const pubky = await findPubkyToAskAbout().catch(() => undefined);
		// Never over a request another app sent meanwhile. The next time Ring opens will do.
		const free = navigation.isFocused() && AppState.currentState === 'active' && !getDeepLink(getStore());
		if (!pubky || !free) {
			asking.current = false;
			return;
		}
		// Asked once it is shown. The pubky's page has the button, whatever becomes of the question.
		setPubkyDataInStore(pubky, { manageInRingAsked: true });
		const answer = (action?: () => void) => (): void => {
			asking.current = false;
			action?.();
		};
		Alert.alert(
			getPubkyDataFromStore(pubky).name,
			t('manageInRing.question'),
			[
				{ text: t('manageInRing.later'), style: 'cancel', onPress: answer() },
				{ text: t('manageInRing.confirm'), onPress: answer(() => manageInRing(pubky, dispatch)) },
			],
			// Android, when another alert takes its place.
			{ onDismiss: answer() },
		);
	}, [dispatch, navigation, t]);

	useRefreshOnFocusAndForeground(ask);
};
