import { Buffer } from 'buffer';
import { get } from '@synonymdev/react-native-pubky';
import { base64UrlDecode } from '../passkey/envelope.ts';

/** The ID, in hex, of the signer that manages a pubky, and the App IDs, in z-base-32, of its apps. */
export type DispatchRecord = { signerId: string; appIds: string[] };

/** What the pubky's public Dispatch record says now, or undefined when it can't be read or lacks one of them. */
export const readDispatchRecord = async (publicKey: string): Promise<DispatchRecord | undefined> => {
	try {
		const file = await get(`pubky://${publicKey}/pub/pubky-dispatch/v1/identity.json`);
		if (file.isErr()) return undefined;
		const { body } = JSON.parse(file.value);
		const { signer, apps } = JSON.parse(Buffer.from(base64UrlDecode(body)).toString('utf8'));
		return {
			signerId: Buffer.from(base64UrlDecode(signer)).toString('hex'),
			appIds: apps.map((app: { app_id: string }) => app.app_id),
		};
	} catch {
		return undefined;
	}
};

const Z_BASE_32 = 'ybndrfg8ejkmcpqxot1uwisza345h769';

/** An App ID given in hex, in z-base-32 as the record and the grants have it. */
export const toZ32AppId = (hex: string): string => {
	const bits = Array.from(hex, digit => parseInt(digit, 16).toString(2).padStart(4, '0')).join('');
	return (bits.match(/.{1,5}/g) ?? []).map(part => Z_BASE_32[parseInt(part.padEnd(5, '0'), 2)]).join('');
};
