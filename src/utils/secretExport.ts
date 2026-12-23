import { getPubkySecretKey, truncatePubky } from './pubky';
import { assertNotAborted, requireDeviceAuthentication } from './deviceAuth';
import { getPubkyDataFromStore } from './store-helpers';
import i18n from '../i18n';
import type { IKeychainData } from '../types/pubky';

/** With `includeMnemonic: false` only the key is read, also while the stored phrase can't be. */
export const getSecretForExport = async (
	pubky: string,
	signal: AbortSignal,
	options: { includeMnemonic?: boolean } = {},
): Promise<IKeychainData> => {
	await requireDeviceAuthentication(i18n.t('deviceAuth.export', { pubky: truncatePubky(pubky) }), signal);
	assertNotAborted(signal);
	if (!getPubkyDataFromStore(pubky) || getPubkyDataFromStore(pubky).sourceApp) {
		throw new Error(i18n.t('backup.couldNotRetrieveSecretKey'));
	}
	const result = await getPubkySecretKey(pubky, options);
	assertNotAborted(signal);
	if (!getPubkyDataFromStore(pubky) || getPubkyDataFromStore(pubky).sourceApp)
		throw new Error(i18n.t('backup.couldNotRetrieveSecretKey'));
	if (result.isErr()) throw new Error(i18n.t('backup.couldNotRetrieveSecretKey'));
	return result.value;
};
