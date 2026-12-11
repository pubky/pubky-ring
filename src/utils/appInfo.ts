import { NativeModules } from 'react-native';

type AppInfoConstants = {
	version?: string;
	buildNumber?: string;
	applicationId: string;
	appIdentifierPrefix?: string;
};

const appInfo = NativeModules.AppInfo as AppInfoConstants;

export const appVersion = appInfo?.version ?? '';
export const appBuildNumber = appInfo?.buildNumber ?? '';
export const appApplicationId = appInfo.applicationId;
export const getAppIdentifierPrefix = (): string =>
	(NativeModules.AppInfo as AppInfoConstants | undefined)?.appIdentifierPrefix ?? '';
