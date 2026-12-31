import { useEffect, useMemo, useRef, useState } from 'react';
import { AppState, Platform } from 'react-native';
import { shallowEqual, useSelector } from 'react-redux';
import { createMMKV } from 'react-native-mmkv';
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
import type { Pubky } from '../types/pubky';
import { isManagedHere, watchInstallIds } from '../utils/dispatch';

// The last answers about who is managed here. Native can't give back what the snapshot says, and after a cold start
// the first read may not be able to tell.
const MANAGED_KEY = 'managedHere';
let storage: ReturnType<typeof createMMKV> | undefined;
const managedStorage = (): ReturnType<typeof createMMKV> =>
	(storage ??= createMMKV({ id: 'passkey-snapshot' }));

/** What was kept, or nothing when it can't be read or isn't a list of store keys. */
const readManaged = (): string[] => {
	try {
		const list: unknown = JSON.parse(managedStorage().getString(MANAGED_KEY) ?? '[]');
		return Array.isArray(list) && list.every(key => typeof key === 'string') ? list : [];
	} catch {
		return [];
	}
};

/**
 * The store keys of the pubkys that Ring manages, as a JSON list, and `undefined` until they were read. Read anew
 * when the store changes, when Ring comes to the front or leaves it, and when a signer ID was saved, which needs no
 * change in the store. A pubky whose answer can't be read keeps its last one, also from before Ring was closed. Only
 * the iOS consent sheet asks, so nothing is read where there is none.
 */
const useManagedPubkys = (pubkys: Record<string, Pubky>): string | undefined => {
	const isAsked = Platform.OS === 'ios' && isPasskeyProviderPlatformSupported();
	const [changes, setChanges] = useState(0);
	const [managed, setManaged] = useState<string | undefined>(isAsked ? undefined : '[]');

	useEffect(() => {
		if (!isAsked) return;
		const readAgain = (): void => setChanges(count => count + 1);
		const subscription = AppState.addEventListener('change', readAgain);
		const unwatch = watchInstallIds(readAgain);
		return () => {
			subscription.remove();
			unwatch();
		};
	}, [isAsked]);

	useEffect(() => {
		if (!isAsked) return;
		let newest = true;
		const keys = Object.keys(pubkys);
		Promise.all(keys.map(key => isManagedHere(key).catch(() => undefined))).then(answers => {
			if (!newest) return;
			setManaged(previous => {
				const before: string[] = previous === undefined ? readManaged() : JSON.parse(previous);
				return JSON.stringify(keys.filter((key, index) => answers[index] ?? before.includes(key)));
			});
		});
		return () => {
			newest = false;
		};
	}, [changes, isAsked, pubkys]);

	useEffect(() => {
		if (!isAsked || managed === undefined) return;
		try {
			managedStorage().set(MANAGED_KEY, managed);
		} catch (e) {
			console.warn('Failed to keep who is managed here', e);
		}
	}, [isAsked, managed]);

	return managed;
};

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
	const managed = useManagedPubkys(pubkys);

	// Nothing is written before the first read, which would take the warning from what was written before.
	const snapshotJson = useMemo(
		() =>
			managed === undefined
				? undefined
				: JSON.stringify(
						buildPasskeySnapshot({
							pubkys,
							autoAuth,
							requireDeviceAuth,
							alwaysShowAuthDetails,
							displayNames,
							managedHere: JSON.parse(managed),
						}),
					),
		[alwaysShowAuthDetails, autoAuth, displayNames, managed, pubkys, requireDeviceAuth],
	);
	const snapshotJsonRef = useRef(snapshotJson);
	const lastWriteSucceededRef = useRef(false);
	const lastEnabledRef = useRef<boolean | null>(null);

	useEffect(() => {
		snapshotJsonRef.current = snapshotJson;
		if (snapshotJson === undefined) return;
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
				snapshotJsonRef.current !== undefined &&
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
