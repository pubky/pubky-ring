import { useEffect, useMemo, useRef } from 'react';
import { AppState, Platform } from 'react-native';
import { shallowEqual, useSelector } from 'react-redux';
import type { RootState } from '../store';
import { getAuthorizablePubkys, getPubkyName } from '../store/selectors/pubkySelectors';
import {
	getAlwaysShowAuthDetails,
	getAutoAuth,
	getRequireDeviceAuth,
} from '../store/selectors/settingsSelectors';
import { buildPasskeySnapshot } from './snapshot';
import {
	getPasskeyProviderStatus,
	isPasskeyProviderPlatformSupported,
	writePasskeySnapshot,
} from './native';

/** Keeps the native passkey providers' non-secret snapshot in step with the store. */
export const usePasskeySnapshotSync = (): void => {
	const pubkys = useSelector(getAuthorizablePubkys);
	const autoAuth = useSelector(getAutoAuth);
	const requireDeviceAuth = useSelector(getRequireDeviceAuth);
	const alwaysShowAuthDetails = useSelector(getAlwaysShowAuthDetails);
	const displayNames = useSelector(
		(state: RootState) => Object.fromEntries(Object.keys(pubkys).map(key => [key, getPubkyName(state, key)])),
		shallowEqual,
	);

	const snapshotJson = useMemo(
		() =>
			JSON.stringify(
				buildPasskeySnapshot({ pubkys, autoAuth, requireDeviceAuth, alwaysShowAuthDetails, displayNames }),
			),
		[alwaysShowAuthDetails, autoAuth, displayNames, pubkys, requireDeviceAuth],
	);
	const snapshotJsonRef = useRef(snapshotJson);
	const lastWriteSucceededRef = useRef(false);
	const lastEnabledRef = useRef<boolean | null>(null);

	useEffect(() => {
		snapshotJsonRef.current = snapshotJson;
		let cancelled = false;
		writePasskeySnapshot(snapshotJson).then(succeeded => {
			if (!cancelled) {
				lastWriteSucceededRef.current = succeeded;
			}
		});
		return () => {
			cancelled = true;
		};
	}, [snapshotJson]);

	useEffect(() => {
		if (Platform.OS !== 'ios' || !isPasskeyProviderPlatformSupported()) return;
		let cancelled = false;

		const refreshProviderState = async (republishOnEnable: boolean): Promise<void> => {
			const status = await getPasskeyProviderStatus();
			if (cancelled) return;
			const wasEnabled = lastEnabledRef.current;
			lastEnabledRef.current = status.enabled;
			if (
				republishOnEnable &&
				status.enabled === true &&
				(wasEnabled !== true || !lastWriteSucceededRef.current)
			) {
				const succeeded = await writePasskeySnapshot(snapshotJsonRef.current);
				if (!cancelled) {
					lastWriteSucceededRef.current = succeeded;
				}
			}
		};

		refreshProviderState(false).then();

		const subscription = AppState.addEventListener('change', state => {
			if (state === 'active') {
				refreshProviderState(true).then();
			}
		});

		return () => {
			cancelled = true;
			subscription.remove();
		};
	}, []);
};
