import { getPublicKeyFromSecretKey } from '@synonymdev/react-native-pubky';
import { err, ok } from '@synonymdev/result';
import { NativeModules } from 'react-native';
import {
	filterUnadoptedExternal,
	getExternalSecretKey,
	listBitkitApps,
	listBitkitSignerIds,
	unpublishAllOwnedPubkys,
	unpublishOwnedPubky,
} from '../src/utils/sharedPubky';

jest.mock('@synonymdev/react-native-pubky', () => ({ getPublicKeyFromSecretKey: jest.fn() }));

const getExternalSecretMock = NativeModules.SharedPubky.getExternalSecret as jest.Mock;
const removeOwnedMock = NativeModules.SharedPubky.removeOwned as jest.Mock;
const removeAllOwnedMock = NativeModules.SharedPubky.removeAllOwned as jest.Mock;
const getPublicKeyFromSecretKeyMock = getPublicKeyFromSecretKey as jest.MockedFunction<
	typeof getPublicKeyFromSecretKey
>;

const PUBKY = 'ufibwbmed6jeq9k4p583go95wofakh9fwpp4k734trq79pd9u1uy';
const SECRET_KEY = 'a'.repeat(64);

describe('getExternalSecretKey', () => {
	beforeEach(() => {
		jest.clearAllMocks();
	});

	it('returns the secret key when it derives the requested pubky', async () => {
		getExternalSecretMock.mockResolvedValue(SECRET_KEY);
		getPublicKeyFromSecretKeyMock.mockResolvedValue(ok({ public_key: PUBKY, uri: '' }));

		const res = await getExternalSecretKey(PUBKY, 'to.bitkit');

		expect(res.isOk() && res.value).toBe(SECRET_KEY);
	});

	it('rejects a secret key that derives a different pubky', async () => {
		getExternalSecretMock.mockResolvedValue(SECRET_KEY);
		getPublicKeyFromSecretKeyMock.mockResolvedValue(ok({ public_key: 'another-pubky', uri: '' }));

		const res = await getExternalSecretKey(PUBKY, 'to.bitkit');

		expect(res.isErr()).toBe(true);
	});

	it('rejects a secret key that cannot be derived from', async () => {
		getExternalSecretMock.mockResolvedValue(SECRET_KEY);
		getPublicKeyFromSecretKeyMock.mockResolvedValue(err('invalid'));

		const res = await getExternalSecretKey(PUBKY, 'to.bitkit');

		expect(res.isErr()).toBe(true);
	});

	it.each([['missing', ''], ['too short', 'a'.repeat(63)], ['not lowercase hex', `${'a'.repeat(62)}ZZ`]])(
		'rejects a %s record without deriving a public key',
		async (_label, secret) => {
			getExternalSecretMock.mockResolvedValue(secret);

			const res = await getExternalSecretKey(PUBKY, 'to.bitkit');

			expect(res.isErr()).toBe(true);
			expect(getPublicKeyFromSecretKeyMock).not.toHaveBeenCalled();
		},
	);
});

describe('listBitkitSignerIds', () => {
	const signerIdsMock = NativeModules.SharedPubky.getBitkitSignerIds as jest.Mock;

	it('lists what Bitkit shares, and tells when it cannot be read', async () => {
		signerIdsMock.mockResolvedValueOnce(['ab'.repeat(16)]);
		expect(await listBitkitSignerIds(PUBKY)).toEqual(['ab'.repeat(16)]);
		expect(signerIdsMock).toHaveBeenCalledWith(PUBKY);

		// A provider can answer without an ID.
		signerIdsMock.mockResolvedValueOnce([null, 'cd'.repeat(16)]);
		expect(await listBitkitSignerIds(PUBKY)).toEqual(['cd'.repeat(16)]);

		signerIdsMock.mockRejectedValueOnce(new Error('Keychain error -25308'));
		expect(await listBitkitSignerIds(PUBKY)).toBeUndefined();
	});
});

describe('listBitkitApps', () => {
	const appsMock = NativeModules.SharedPubky.getBitkitApps as jest.Mock;
	const app = { appId: 'ab'.repeat(16), clientId: 'bitkit.to' };

	it('lists what Bitkit shares, and nothing when it cannot be read', async () => {
		// A provider can answer without a value.
		appsMock.mockResolvedValueOnce([app, { appId: 'cd'.repeat(16), clientId: null }, null]);
		expect(await listBitkitApps(PUBKY)).toEqual([app]);
		expect(appsMock).toHaveBeenCalledWith(PUBKY);

		appsMock.mockRejectedValueOnce(new Error('Keychain error -25308'));
		expect(await listBitkitApps(PUBKY)).toEqual([]);
	});
});

describe('filterUnadoptedExternal', () => {
	const external = [
		{ pubky: PUBKY, sourceApp: 'to.bitkit' },
		{ pubky: 'other', sourceApp: 'to.bitkit.dev' },
	];

	it('keeps only the external pubkys that are not already in the app', () => {
		expect(filterUnadoptedExternal(external, [PUBKY])).toEqual([external[1]]);
	});

	it('keeps every external pubky when none is adopted', () => {
		expect(filterUnadoptedExternal(external, [])).toEqual(external);
	});
});

describe.each([
	['unpublishOwnedPubky', removeOwnedMock, () => unpublishOwnedPubky(PUBKY)],
	['unpublishAllOwnedPubkys', removeAllOwnedMock, unpublishAllOwnedPubkys],
])('%s', (_name, nativeMock, unpublish) => {
	it('reports a failed native removal instead of swallowing it', async () => {
		nativeMock.mockRejectedValueOnce(new Error('Keychain error -25244'));

		const res = await unpublish();

		expect(res.isErr()).toBe(true);
	});
});
