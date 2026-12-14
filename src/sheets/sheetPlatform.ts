import { Platform } from 'react-native';

const MAX_ANDROID_SHEET_FALLBACK_API_LEVEL = 34;

// Android's native form sheet can slide away before a pending revocation can block dismissal.
export const shouldUseAndroidSheetFallback = (routeName: string): boolean =>
	Platform.OS === 'android' &&
	(routeName === 'RevokeGrantSheet' || Platform.Version <= MAX_ANDROID_SHEET_FALLBACK_API_LEVEL);
