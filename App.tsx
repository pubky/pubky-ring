import React, { useEffect, useMemo, useRef } from 'react';
import { ThemeProvider } from 'styled-components/native';
import { AppState, Linking, Platform, useColorScheme } from 'react-native';
import { useDispatch, useSelector } from 'react-redux';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import NetInfo from '@react-native-community/netinfo';
import { darkTheme, lightTheme } from './src/theme';
import RootNavigator from './src/navigation/RootNavigator.tsx';
import { ETheme } from './src/types/settings.ts';
import { getIsOnline, getTheme } from './src/store/selectors/settingsSelectors.ts';
import SafeAreaView from './src/components/SafeAreaView.tsx';
import { updateIsOnline } from './src/store/slices/settingsSlice.ts';
import { checkNetworkConnection } from './src/utils/helpers.ts';
import { setDeepLink } from './src/store/slices/pubkysSlice.ts';
import { onAppLink } from './src/authLink/native';
import { parseInput } from './src/utils/inputParser.ts';
import { finishManageInRing, resumeAllDispatch, resumeSkippedDispatch } from './src/utils/manageInRing.ts';
import { clearDeletedSessions, publishAllOwnedPubkys } from './src/utils/pubky.ts';
import {
	getKeychainWipeEpoch,
	isKeychainWipeActiveOrCompleted,
	migrateAllPubkyKeychainEntries,
} from './src/utils/keychain.ts';
import { getAllPubkysFromStore } from './src/utils/store-helpers.ts';
import { usePasskeySnapshotSync } from './src/passkey/usePasskeySnapshotSync.ts';
import { showToast } from './src/utils/toast.ts';
import './src/theme/toast';

/** A link that only opens Ring: `pubkyring://` with nothing behind it. */
const BARE_LINK = /^pubkyring:\/{0,3}$/i;

/** Outlives a mount: Android can recreate the app while a link is still read or parsed. */
const androidLinks = { newest: 0 };

function App(): React.JSX.Element {
	const colorScheme = useColorScheme();
	const currentTheme = useSelector(getTheme);
	const isOnline = useSelector(getIsOnline);
	const isOnlineRef = useRef(isOnline);
	isOnlineRef.current = isOnline;
	const dispatch = useDispatch();
	const { t } = useTranslation();
	usePasskeySnapshotSync();

	// Handle deep linking
	useEffect(() => {
		// How many links came so far: only the newest one counts.
		const links = Platform.OS === 'android' ? androidLinks : { newest: 0 };

		// Handle the deep link using the unified input parser
		const handleDeepLink = async (url: string): Promise<void> => {
			if (BARE_LINK.test(url)) return;
			const turn = ++links.newest;
			const parsedInput = await parseInput(url, 'deeplink');
			if (turn === links.newest) dispatch(setDeepLink(JSON.stringify(parsedInput)));
		};

		// On Android, Linking.getInitialURL() can still see the outgoing consent activity. A link is given out
		// only once there, so one that is still read or parsed counts also after an unmount.
		if (Platform.OS === 'android') return onAppLink(handleDeepLink);

		const getInitialURL = async (): Promise<void> => {
			try {
				const url = await Linking.getInitialURL();
				// One that the listener got meanwhile is newer.
				if (url && !links.newest) {
					handleDeepLink(url);
				}
			} catch (err) {
				console.error('Error getting initial URL:', err);
			}
		};

		// Set up deep link listeners for when app is already running
		const subscription = Linking.addEventListener('url', ({ url }) => {
			handleDeepLink(url);
		});

		// Check for initial URL on mount
		getInitialURL();

		// Cleanup subscription, and drop a link that is still read or parsed
		return (): void => {
			links.newest++;
			subscription.remove();
		};
	}, [dispatch]);

	// Migrate legacy keychain entries into split device-only storage, then publish owned pubkys.
	// Retry when returning to the foreground if any migration was deferred while the device was locked.
	useEffect(() => {
		let cancelled = false;
		let pendingRetry = false;
		let wasInBackground = false;

		const runKeychainStartup = async (): Promise<void> => {
			const startEpoch = typeof getKeychainWipeEpoch === 'function' ? getKeychainWipeEpoch() : 0;
			const summary = await migrateAllPubkyKeychainEntries(getAllPubkysFromStore());
			if (
				cancelled ||
				(typeof isKeychainWipeActiveOrCompleted === 'function' && isKeychainWipeActiveOrCompleted(startEpoch))
			) {
				return;
			}
			pendingRetry = summary.deferred > 0;
			await publishAllOwnedPubkys(getAllPubkysFromStore());
			await finishManageInRing(dispatch);
			await resumeAllDispatch(dispatch);
		};

		clearDeletedSessions(dispatch);
		runKeychainStartup();

		const subscription = AppState.addEventListener('change', nextState => {
			if (nextState === 'background') wasInBackground = true;
			if (nextState !== 'active') return;
			clearDeletedSessions(dispatch);
			if (pendingRetry) {
				runKeychainStartup();
			} else if (wasInBackground) {
				// Not after `inactive` alone: on iOS a Face ID prompt causes that too.
				resumeAllDispatch(dispatch);
			}
			wasInBackground = false;
		});

		return (): void => {
			cancelled = true;
			subscription.remove();
		};
	}, [dispatch]);

	useEffect(() => {
		// Defer network check to avoid blocking initial render
		const timer = setTimeout(() => {
			checkNetworkConnection({
				prevNetworkState: isOnlineRef.current,
				dispatch,
				displayToastIfOnline: false,
				displayToastIfOffline: true,
			});
		}, 500);

		const unsubscribe = NetInfo.addEventListener(state => {
			const isConnected = state?.isConnected ?? false;
			if (isConnected) resumeSkippedDispatch(dispatch);
			if (isOnlineRef.current !== isConnected) {
				dispatch(updateIsOnline({ isOnline: isConnected }));
				if (isConnected) {
					showToast({
						type: 'success',
						title: t('network.backOnline'),
						description: t('network.backOnlineDescription'),
					});
				} else {
					showToast({
						type: 'error',
						title: t('network.currentlyOffline'),
						description: t('network.offlineDescription'),
						autoHide: false,
					});
				}
			}
		});

		// Cleanup subscription on unmount
		return (): void => {
			clearTimeout(timer);
			unsubscribe();
		};
	}, [dispatch, t]);

	const theme = useMemo(() => {
		switch (currentTheme) {
			case ETheme.system:
				return colorScheme === 'dark' ? darkTheme : lightTheme;
			case ETheme.dark:
				return darkTheme;
			case ETheme.light:
				return lightTheme;
			default:
				return darkTheme;
		}
	}, [colorScheme, currentTheme]);

	return (
		<ThemeProvider theme={theme}>
			<SafeAreaProvider>
				<SafeAreaView edges={['top', 'left', 'right']}>
					<RootNavigator />
				</SafeAreaView>
			</SafeAreaProvider>
		</ThemeProvider>
	);
}

export default App;
