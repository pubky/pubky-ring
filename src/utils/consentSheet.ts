import { authLink } from '../authLink/native';

/**
 * Whether an alert of Ring would open on the Android link or passkey sheet now. Native answers at once, as that
 * goes by the activity in front: a sheet left behind holds nothing back. iOS has no such sheets, nor the module.
 */
export const isConsentSheetInFront = (): boolean => authLink?.isConsentSheetInFront() ?? false;
