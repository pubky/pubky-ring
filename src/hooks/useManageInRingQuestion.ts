import { useCallback, useRef } from 'react';
import { Alert, AppState } from 'react-native';
import { useNavigation } from '@react-navigation/native';
import { useTranslation } from 'react-i18next';
import { useDispatch, useSelector } from 'react-redux';
import type { RootState } from '../store';
import { getAllPubkys, getDeepLink } from '../store/selectors/pubkySelectors.ts';
import { isConsentSheetInFront } from '../utils/consentSheet.ts';
import {
	findPubkyToAskAbout,
	hasUntoldReconnects,
	holdAlert,
	isAlertOpen,
	manageInRing,
	tellReconnects,
} from '../utils/manageInRing.ts';
import { getPubkyDisplayName } from '../utils/pubkyNames.ts';
import { flushStore, getPubkyDataFromStore, getStore, setPubkyDataInStore } from '../utils/store-helpers.ts';
import { useRefreshOnFocusAndForeground } from './useRefreshOnFocusAndForeground.ts';

/**
 * When Ring opens on the screen that uses this: asks once per pubky whether Ring should manage it
 * instead of the Bitkit on this phone. First comes what `useReconnectNotice` says elsewhere: one alert at a time.
 */
export const useManageInRingQuestion = (): void => {
	const { t } = useTranslation();
	const dispatch = useDispatch();
	const navigation = useNavigation();
	const hasUntold = useSelector((state: RootState) => hasUntoldReconnects(getAllPubkys(state)));
	// One question at a time, from looking for the pubky to the answer.
	const asking = useRef(false);

	const ask = useCallback(async (): Promise<void> => {
		if (asking.current) return;
		asking.current = true;
		const done = (): void => {
			asking.current = false;
		};
		const tell = (): boolean => navigation.isFocused() && tellReconnects(done);
		if (hasUntold && tell()) return;
		const pubky = await findPubkyToAskAbout().catch(() => undefined);
		// There can be something to say only since then.
		if (tell()) return;
		// Never over a request another app sent meanwhile, or another alert. The next time Ring opens will do.
		const isFree = (): boolean =>
			navigation.isFocused() &&
			AppState.currentState === 'active' &&
			!getDeepLink(getStore()) &&
			!isConsentSheetInFront() &&
			!isAlertOpen();
		if (!pubky || !isFree()) return done();
		// Asked once it is shown, and saved before that: Ring may be closed without an answer. The pubky's
		// page has the button, whatever becomes of the question.
		setPubkyDataInStore(pubky, { manageInRingAsked: true });
		await flushStore().catch(() => undefined);
		// Deleted meanwhile, or no longer the time to ask.
		const data = getPubkyDataFromStore(pubky);
		const isTold = tell();
		if (!data || !isFree()) {
			if (data) setPubkyDataInStore(pubky, { manageInRingAsked: false });
			if (!isTold) done();
			return;
		}
		const close = holdAlert(done);
		Alert.alert(
			getPubkyDisplayName(data),
			t('manageInRing.question'),
			[
				{ text: t('manageInRing.later'), style: 'cancel', onPress: close },
				{
					text: t('manageInRing.confirm'),
					onPress: () => {
						close();
						manageInRing(pubky, dispatch);
					},
				},
			],
			// Android, when another alert takes its place.
			{ onDismiss: close },
		);
	}, [dispatch, hasUntold, navigation, t]);

	useRefreshOnFocusAndForeground(ask);
};
