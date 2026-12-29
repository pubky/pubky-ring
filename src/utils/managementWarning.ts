/**
 * The warning that a sign-in request includes the files this Ring manages a pubky with. Both sheets that review a
 * request get the answer with it, before they show.
 */

import type { PubkyAuthDetails } from '@synonymdev/react-native-pubky';
import { coversManagementFiles } from './authCapabilities.ts';
import { isDispatchEnrollmentUrl, isManagedHere } from './dispatch.ts';

/**
 * Whether to warn of a request for `pubky`. Reads nothing for one that doesn't include the files, nor for a
 * Dispatch enrollment, where Ring refuses them. When it can't be read who manages the pubky, warns: the request
 * does include the files, and Ring can't rule out that it manages them.
 */
export const needsManagementWarning = async (
	pubky: string,
	authUrl: string,
	{ kind, capabilities }: Pick<PubkyAuthDetails, 'kind' | 'capabilities'>,
): Promise<boolean> => {
	if (!coversManagementFiles(capabilities ?? [])) return false;
	if (kind !== 'parent_grant' && isDispatchEnrollmentUrl(authUrl)) return false;
	return (await isManagedHere(pubky).catch(() => undefined)) ?? true;
};
