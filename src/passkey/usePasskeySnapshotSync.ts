import { useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Platform } from 'react-native';
import { shallowEqual, useSelector } from 'react-redux';
import type { RootState } from '../store';
import { getAuthorizablePubkys, getPubkyName } from '../store/selectors/pubkySelectors';
import {
	getAlwaysShowAuthDetails,
	getAutoAuth,
	getRequireDeviceAuth,
} from '../store/selectors/settingsSelectors';
import { readAvatarThumbnailForSnapshot } from '../utils/profileAvatar';
import { buildPasskeySnapshot } from './snapshot';
import { getPasskeyProviderStatus, isPasskeyProviderPlatformSupported, writePasskeySnapshot } from './native';

const EMPTY_AVATARS: Record<string, string> = {};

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
	const imageEntries = useMemo(
		() =>
			Platform.OS === 'ios'
				? Object.entries(pubkys)
						.filter(([, value]) => Boolean(value?.image))
						.map(([key, value]) => [key, value.image] as const)
						.sort(([a], [b]) => a.localeCompare(b))
				: [],
		[pubkys],
	);
	const imageSignature = useMemo(
		() => imageEntries.map(([key, uri]) => `${key}=${uri}`).join('|'),
		[imageEntries],
	);
	const [avatarState, setAvatarState] = useState<{
		signature: string;
		byKey: Record<string, string>;
	}>({ signature: '', byKey: EMPTY_AVATARS });

	useEffect(() => {
		if (!imageSignature) {
			return;
		}
		let cancelled = false;
		Promise.all(
			imageEntries.map(async ([key, uri]) => {
				const encoded = await readAvatarThumbnailForSnapshot(uri);
				return [key, encoded] as const;
			}),
		).then(results => {
			if (cancelled) return;
			const nextByKey: Record<string, string> = {};
			for (const [key, encoded] of results) {
				if (encoded) {
					nextByKey[key] = encoded;
				}
			}
			setAvatarState({ signature: imageSignature, byKey: nextByKey });
		});
		return () => {
			cancelled = true;
		};
	}, [imageEntries, imageSignature]);

	const avatarBase64ByKey =
		imageSignature && avatarState.signature === imageSignature ? avatarState.byKey : EMPTY_AVATARS;

	const snapshotJson = useMemo(
		() =>
			JSON.stringify(
				buildPasskeySnapshot({
					pubkys,
					autoAuth,
					requireDeviceAuth,
					alwaysShowAuthDetails,
					displayNames,
					avatarBase64ByKey,
				}),
			),
		[alwaysShowAuthDetails, autoAuth, avatarBase64ByKey, displayNames, pubkys, requireDeviceAuth],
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
