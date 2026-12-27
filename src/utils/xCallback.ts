import { Linking } from 'react-native';
import { holdWhileLeaving } from './dispatch.ts';
import type { XCallbackParams } from './inputParser';

/**
 * Safely opens a URL via Linking, catching errors from unregistered schemes.
 * False when it couldn't be opened. What the runs say waits until Ring has left.
 */
const safeOpenURL = async (url: string): Promise<boolean> => {
	holdWhileLeaving();
	try {
		await Linking.openURL(url);
		return true;
	} catch {
		console.warn('Failed to open x-callback URL');
		return false;
	}
};

/**
 * Appends query parameters to a URL, respecting existing query strings.
 */
const appendParams = (baseUrl: string, params: Record<string, string>): string => {
	const separator = baseUrl.includes('?') ? '&' : '?';
	const queryParams = new URLSearchParams(params).toString();
	return `${baseUrl}${separator}${queryParams}`;
};

/**
 * Opens the x-success URL if provided. False when it couldn't be opened.
 */
export const openXSuccess = async (xCallback?: XCallbackParams): Promise<boolean> =>
	xCallback?.xSuccess ? safeOpenURL(xCallback.xSuccess) : true;

/**
 * Opens the x-error URL with errorCode and errorMessage appended as query params. False when it
 * couldn't be opened.
 */
export const openXError = async (
	xCallback: XCallbackParams | undefined,
	errorCode: string,
	errorMessage: string,
): Promise<boolean> =>
	xCallback?.xError ? safeOpenURL(appendParams(xCallback.xError, { errorCode, errorMessage })) : true;

/**
 * Opens the x-cancel URL if provided. False when it couldn't be opened.
 */
export const openXCancel = async (xCallback?: XCallbackParams): Promise<boolean> =>
	xCallback?.xCancel ? safeOpenURL(xCallback.xCancel) : true;
