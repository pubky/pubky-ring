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
import { publishAllOwnedPubkys } from './src/utils/pubky.ts';
import { republishPkdnsPackets } from './src/utils/pkdns.ts';
import {
	getKeychainWipeEpoch,
	isKeychainWipeActiveOrCompleted,
	migrateAllPubkyKeychainEntries,
} from './src/utils/keychain.ts';
import { getAllPubkysFromStore } from './src/utils/store-helpers.ts';
import { usePasskeySnapshotSync } from './src/passkey/usePasskeySnapshotSync.ts';
import { showToast } from './src/utils/toast.ts';
import './src/theme/toast';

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
		const handleDeepLink = async (url: string): Promise<void> => {
			const parsedInput = await parseInput(url, 'deeplink');
			dispatch(setDeepLink(JSON.stringify(parsedInput)));
		};

		// On Android, Linking.getInitialURL() can still see the outgoing consent activity.
		if (Platform.OS === 'android') return onAppLink(handleDeepLink);

		const getInitialURL = async (): Promise<void> => {
			try {
				const url = await Linking.getInitialURL();
				if (url) {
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

		// Cleanup subscription
		return (): void => {
			subscription.remove();
		};
	}, [dispatch]);

	// Migrate legacy keychain entries into split device-only storage, then publish owned pubkys.
	// Retry when returning to the foreground if any migration was deferred while the device was locked.
	useEffect(() => {
		let cancelled = false;
		let pendingRetry = false;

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
		};

		runKeychainStartup();

		const subscription = AppState.addEventListener('change', nextState => {
			if (nextState === 'active' && pendingRetry) {
				runKeychainStartup();
			}
		});

		return (): void => {
			cancelled = true;
			subscription.remove();
		};
	}, []);

	// Keep each owned pubky's DNS packet, including its homeserver record, alive on the DHT.
	useEffect(() => {
		republishPkdnsPackets(getAllPubkysFromStore());
		const subscription = AppState.addEventListener('change', state => {
			if (state === 'active') republishPkdnsPackets(getAllPubkysFromStore());
		});
		return (): void => subscription.remove();
	}, []);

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
