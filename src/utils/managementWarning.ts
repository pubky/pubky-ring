/**
 * The warning that a sign-in request asks to write the files this Ring manages a pubky with. Both sheets that
 * review a request get the answer with it, before they show.
 */

import type { PubkyAuthDetails } from '@synonymdev/react-native-pubky';
import { writesManagementFiles } from './authCapabilities.ts';
import { isDispatchEnrollmentUrl, isManagedHere } from './dispatch.ts';

/**
 * Whether to warn of a request for `pubky`. Reads nothing for one that doesn't ask to write the files, nor for a
 * Dispatch enrollment, where Ring refuses that. When it can't be told who manages the pubky, warns: the request
 * does ask to write them, and Ring can't rule out that it manages the pubky.
 */
export const needsManagementWarning = async (
	pubky: string,
	authUrl: string,
	{ kind, capabilities }: Pick<PubkyAuthDetails, 'kind' | 'capabilities'>,
): Promise<boolean> => {
	if (!writesManagementFiles(capabilities ?? [])) return false;
	if (kind !== 'parent_grant' && isDispatchEnrollmentUrl(authUrl)) return false;
	return (await isManagedHere(pubky).catch(() => undefined)) ?? true;
};
