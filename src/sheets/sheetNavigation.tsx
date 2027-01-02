import { CommonActions, createNavigationContainerRef, StackActions } from '@react-navigation/native';
import type { RootStackParamList } from '../navigation/types.ts';
import type { SheetId, SheetParamsById } from './types.ts';

type SheetRouteName = keyof {
	[TRouteName in keyof RootStackParamList as TRouteName extends `${string}Sheet` ? TRouteName : never]: true;
};

type OptionalSheetId = {
	[TSheetId in SheetId]: undefined extends RootStackParamList[(typeof sheetRouteById)[TSheetId]]
		? TSheetId
		: never;
}[SheetId];

type ShowSheetArgs<TSheetId extends SheetId> = TSheetId extends OptionalSheetId
	? [id: TSheetId, params?: SheetParamsById[TSheetId]]
	: [id: TSheetId, params: SheetParamsById[TSheetId]];

const sheetRouteById: Record<SheetId, SheetRouteName> = {
	backup: 'BackupSheet',
	auth: 'AuthSheet',
	'enable-passkey': 'EnablePasskeySheet',
	'delete-pubky': 'DeletePubkySheet',
	'edit-pubky': 'EditPubkySheet',
	'add-pubky': 'AddPubkySheet',
	migrate: 'MigrateSheet',
	'revoke-grant': 'RevokeGrantSheet',
	'legacy-sunset': 'LegacySunsetSheet',
	'use-external-pubky': 'UseExternalPubkySheet',
};

let pendingSheetNavigation: Array<{
	routeName: SheetRouteName;
	params?: SheetParamsById[SheetId];
}> = [];

export const navigationRef = createNavigationContainerRef<RootStackParamList>();

const navigateToSheet = (routeName: SheetRouteName, params?: SheetParamsById[SheetId]): void => {
	if (navigationRef.isReady()) {
		const rootState = navigationRef.getRootState();
		const sheetRouteNames = new Set<string>(Object.values(sheetRouteById));
		const routes = [
			...rootState.routes.filter(route => !sheetRouteNames.has(route.name)),
			{
				name: routeName,
				params,
			},
		];

		navigationRef.dispatch(
			CommonActions.reset({
				...rootState,
				routes,
				index: routes.length - 1,
			}),
		);
		return;
	}

	pendingSheetNavigation = [...pendingSheetNavigation, { routeName, params }];
};

export const flushPendingSheetNavigation = (): void => {
	const pending = pendingSheetNavigation;
	pendingSheetNavigation = [];
	pending.forEach(({ routeName, params }) => navigateToSheet(routeName, params));
};

const getRootSheetRouteIndex = (routeName: SheetRouteName): number => {
	if (!navigationRef.isReady()) {
		return -1;
	}

	const rootState = navigationRef.getRootState();
	for (let index = rootState.routes.length - 1; index >= 0; index -= 1) {
		if (rootState.routes[index].name === routeName) {
			return index;
		}
	}

	return -1;
};

export const waitForSheetToClose = (id: SheetId): Promise<void> => {
	const isOpen = (): boolean => getRootSheetRouteIndex(sheetRouteById[id]) !== -1;
	if (!isOpen()) return Promise.resolve();

	return new Promise(resolve => {
		const unsubscribe = navigationRef.addListener('state', () => {
			if (isOpen()) return;
			unsubscribe();
			resolve();
		});
	});
};

const closeRootSheetRoute = (routeName: SheetRouteName): boolean => {
	if (!navigationRef.isReady()) {
		return false;
	}

	const rootState = navigationRef.getRootState();
	const routeIndex = getRootSheetRouteIndex(routeName);

	if (routeIndex === -1 || rootState.routes.length <= 1) {
		return false;
	}

	if (routeIndex === rootState.index) {
		navigationRef.dispatch({
			...StackActions.pop(1),
			target: rootState.key,
		});
		return true;
	}

	const routes = rootState.routes.filter((_, index) => index !== routeIndex);
	navigationRef.dispatch(
		CommonActions.reset({
			...rootState,
			routes,
			index: Math.min(rootState.index, routes.length - 1),
		}),
	);
	return true;
};

export const showSheet = <TSheetId extends SheetId>(...args: ShowSheetArgs<TSheetId>): void => {
	const [id, params] = args;
	navigateToSheet(sheetRouteById[id], params);
};

export const hideSheet = (id: SheetId): void => {
	closeRootSheetRoute(sheetRouteById[id]);
};

const resetRootRoutes = (
	routes: Array<{
		name: keyof RootStackParamList;
		params?: RootStackParamList[keyof RootStackParamList];
	}>,
): void => {
	if (!navigationRef.isReady()) {
		return;
	}

	navigationRef.dispatch(
		CommonActions.reset({
			index: routes.length - 1,
			routes,
		}),
	);
};

export const resetRootToHome = (): void => {
	resetRootRoutes([{ name: 'Home' }]);
};

export const resetRootToHomeWithSheet = <TSheetId extends SheetId>(
	...args: ShowSheetArgs<TSheetId>
): void => {
	const [id, params] = args;
	resetRootRoutes([
		{ name: 'Home' },
		{
			name: sheetRouteById[id],
			params,
		},
	]);
};

const sheetRouteNameSet = new Set<string>(Object.values(sheetRouteById));

/** Leave modal setup before entering the normal Settings screen hierarchy. */
export const openHomeserverSettings = (): void => {
	if (!navigationRef.isReady()) return;
	const rootState = navigationRef.getRootState();
	const screens = rootState.routes.filter(route => !sheetRouteNameSet.has(route.name));
	const settingsIndex = screens.findIndex(route => route.name === 'Settings');
	const routes = [
		...(settingsIndex >= 0
			? screens.slice(0, settingsIndex + 1)
			: [...(screens.length ? screens : [{ name: 'Home' }]), { name: 'Settings' }]),
		{ name: 'Homeservers' },
	];
	// Remove the sheet in the same update: iOS otherwise inherits its modal presentation.
	navigationRef.dispatch({
		...CommonActions.reset({ ...rootState, routes, index: routes.length - 1 }),
		target: rootState.key,
	});
};

/** Whether a sheet is open over the screens. */
export const isSheetOpen = (): boolean => {
	if (!navigationRef.isReady()) return false;
	const { routes } = navigationRef.getRootState();
	return sheetRouteNameSet.has(routes[routes.length - 1]?.name);
};

/** Closes whichever sheet is currently on top of the root stack, if any. */
export const hideActiveSheet = (): void => {
	if (!navigationRef.isReady()) {
		return;
	}
	const rootState = navigationRef.getRootState();
	const top = rootState.routes[rootState.routes.length - 1];
	if (top && sheetRouteNameSet.has(top.name)) {
		closeRootSheetRoute(top.name as SheetRouteName);
	}
};
