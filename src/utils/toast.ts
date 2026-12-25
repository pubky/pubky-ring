import { showToast as showNativeToast, type ToastOptions } from '@synonymdev/react-native-toast';

/** Every toast shows two lines: a title and a description. */
export type TwoLineToastOptions = ToastOptions & { description: string };

let shown = 0;
/** How many toasts were shown: another one since takes the place of the one before at once. */
export const shownToasts = (): number => shown;

/**
 * Shows a toast. Use this instead of the library's `showToast`, which makes the
 * description optional (enforced by ESLint `no-restricted-imports`).
 */
export const showToast = (options: TwoLineToastOptions): void => {
	shown += 1;
	showNativeToast(options);
};
