import { showToast as showNativeToast, type ToastOptions } from '@synonymdev/react-native-toast';

/** Every toast shows two lines: a title and a description. */
export type TwoLineToastOptions = ToastOptions & { description: string };

/**
 * Shows a toast. Use this instead of the library's `showToast`, which makes the
 * description optional (enforced by ESLint `no-restricted-imports`).
 */
export const showToast = (options: TwoLineToastOptions): void => showNativeToast(options);
