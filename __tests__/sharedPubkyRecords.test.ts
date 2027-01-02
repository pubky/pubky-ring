import Keychain from 'react-native-keychain';
import { showToast } from '@synonymdev/react-native-toast';
import { err, ok } from '@synonymdev/result';
import { wipeKeychain } from '../src/utils/keychain';
import { adoptExternalPubky, deletePubky, pruneMissingExternalPubkys } from '../src/utils/pubky';
import { listExternalPubkys, unpublishAllOwnedPubkys, unpublishOwnedPubky } from '../src/utils/sharedPubky';
import { SHARED_PUBKY_SERVICE } from '../src/utils/constants';
import { getAllPubkysFromStore, getPubkyDataFromStore } from '../src/utils/store-helpers';
import { defaultPubkyState } from '../src/store/shapes/pubky';
import { TPubkys } from '../src/types/pubky';

jest.mock('@synonymdev/react-native-pubky');

jest.mock('react-native-keychain', () => ({
	__esModule: true,
	default: {
		getAllGenericPasswordServices: jest.fn(async () => []),
		resetGenericPassword: jest.fn(async () => true),
	},
}));

jest.mock('uuid', () => ({
	__esModule: true,
	v5: jest.fn(() => 'session-id'),
}));

jest.mock('../src/i18n', () => ({
	__esModule: true,
	default: {
		t: (key: string) => key,
	},
}));

jest.mock('../src/utils/sharedPubky', () => ({
	__esModule: true,
	listExternalPubkys: jest.fn(),
	publishOwnedPubky: jest.fn(async () => undefined),
	unpublishAllOwnedPubkys: jest.fn(),
	unpublishOwnedPubky: jest.fn(),
}));

jest.mock('../src/store/slices/pubkysSlice', () => ({
	__esModule: true,
	addProcessing: jest.fn(payload => ({ type: 'pubky/addProcessing', payload })),
	addPubky: jest.fn(payload => ({ type: 'pubky/addPubky', payload })),
	addSession: jest.fn(payload => ({ type: 'pubky/addSession', payload })),
	addSessionToClear: jest.fn(payload => ({ type: 'pubky/addSessionToClear', payload })),
	removeProcessing: jest.fn(payload => ({ type: 'pubky/removeProcessing', payload })),
	removePubky: jest.fn(payload => ({ type: 'pubky/removePubky', payload })),
	removeSession: jest.fn(payload => ({ type: 'pubky/removeSession', payload })),
	setHomeserver: jest.fn(payload => ({ type: 'pubky/setHomeserver', payload })),
	setPubkyData: jest.fn(payload => ({ type: 'pubky/setPubkyData', payload })),
	setSignedUp: jest.fn(payload => ({ type: 'pubky/setSignedUp', payload })),
}));

jest.mock('../src/utils/helpers.ts', () => ({
	__esModule: true,
	checkNetworkConnection: jest.fn(async () => true),
}));

jest.mock('../src/utils/store-helpers', () => ({
	__esModule: true,
	getSessionsToClearFromStore: jest.fn(() => []),
	getPubkyDataFromStore: jest.fn(),
	getAllPubkysFromStore: jest.fn(() => ({})),
}));

jest.mock('@synonymdev/react-native-toast', () => ({
	__esModule: true,
	showToast: jest.fn(),
}));

const PUBKY = 'ufibwbmed6jeq9k4p583go95wofakh9fwpp4k734trq79pd9u1uy';
const EXTERNAL_PUBKY = 'pbkdgr9ubmtpkrx9zjsgxhxd6zfkmqg1tgmnh1ysnnhzuxeaikoy';

const getAllGenericPasswordServicesMock = Keychain.getAllGenericPasswordServices as jest.Mock;
const resetGenericPasswordMock = Keychain.resetGenericPassword as jest.Mock;

beforeEach(() => {
	jest.clearAllMocks();
	getAllGenericPasswordServicesMock.mockResolvedValue([PUBKY, SHARED_PUBKY_SERVICE]);
	resetGenericPasswordMock.mockResolvedValue(true);
	(unpublishAllOwnedPubkys as jest.Mock).mockResolvedValue(ok(undefined));
	(unpublishOwnedPubky as jest.Mock).mockResolvedValue(ok(undefined));
	(getPubkyDataFromStore as jest.Mock).mockReturnValue(undefined);
});

describe('wipeKeychain', () => {
	it('unpublishes the owned shared records instead of resetting the shared service', async () => {
		getAllGenericPasswordServicesMock.mockResolvedValue([
			`pubky-secret:${PUBKY}`,
			`pubky-mnemonic:${PUBKY}`,
			PUBKY,
			SHARED_PUBKY_SERVICE,
		]);
		const res = await wipeKeychain();

		expect(res.isOk()).toBe(true);
		expect(resetGenericPasswordMock).toHaveBeenCalledWith({
			service: `pubky-secret:${PUBKY}`,
			accessGroup: 'app.pubkyring.passkey',
		});
		expect(resetGenericPasswordMock).toHaveBeenCalledWith({
			service: `pubky-mnemonic:${PUBKY}`,
			accessGroup: 'app.pubkyring',
		});
		expect(resetGenericPasswordMock).toHaveBeenCalledWith({
			service: PUBKY,
			accessGroup: 'app.pubkyring',
		});
		expect(resetGenericPasswordMock).not.toHaveBeenCalledWith(
			expect.objectContaining({ service: SHARED_PUBKY_SERVICE }),
		);
		expect(unpublishAllOwnedPubkys).toHaveBeenCalled();
	});

	it('keeps the private keychain when the shared records cannot be removed', async () => {
		(unpublishAllOwnedPubkys as jest.Mock).mockResolvedValue(err('delete failed'));

		const res = await wipeKeychain();

		expect(res.isErr()).toBe(true);
		expect(resetGenericPasswordMock).not.toHaveBeenCalled();
	});
});

describe('deletePubky', () => {
	it('resets the split and legacy keychain entries and unpublishes the shared record', async () => {
		await deletePubky(PUBKY, jest.fn());
		await new Promise(setImmediate);

		expect(resetGenericPasswordMock).toHaveBeenCalledWith({
			service: `pubky-secret:${PUBKY}`,
			accessGroup: 'app.pubkyring.passkey',
		});
		expect(resetGenericPasswordMock).toHaveBeenCalledWith({
			service: `pubky-mnemonic:${PUBKY}`,
			accessGroup: 'app.pubkyring',
		});
		expect(resetGenericPasswordMock).toHaveBeenCalledWith({
			service: PUBKY,
			accessGroup: 'app.pubkyring',
		});
		expect(unpublishOwnedPubky).toHaveBeenCalledWith(PUBKY);
	});

	it('keeps the pubky when the shared record cannot be removed', async () => {
		(unpublishOwnedPubky as jest.Mock).mockResolvedValue(err('delete failed'));
		const dispatch = jest.fn();

		const res = await deletePubky(PUBKY, dispatch);
		await new Promise(setImmediate);

		expect(res.isErr()).toBe(true);
		expect(dispatch).not.toHaveBeenCalled();
		expect(resetGenericPasswordMock).not.toHaveBeenCalled();
	});

	it('removes the reference to an adopted pubky, and a copy of its key that was left here', async () => {
		(getPubkyDataFromStore as jest.Mock).mockReturnValue({ sourceApp: 'to.bitkit' });
		const dispatch = jest.fn();

		await deletePubky(EXTERNAL_PUBKY, dispatch);
		await new Promise(setImmediate);

		expect(dispatch).toHaveBeenCalledWith({ type: 'pubky/removePubky', payload: EXTERNAL_PUBKY });
		expect(resetGenericPasswordMock).toHaveBeenCalledWith({
			service: `pubky-secret:${EXTERNAL_PUBKY}`,
			accessGroup: 'app.pubkyring.passkey',
		});
		// What the other app shares is its own.
		expect(unpublishOwnedPubky).not.toHaveBeenCalled();
		expect(resetGenericPasswordMock).not.toHaveBeenCalledWith(
			expect.objectContaining({ service: SHARED_PUBKY_SERVICE }),
		);
	});
});

describe('pruneMissingExternalPubkys', () => {
	const pubkys: TPubkys = {
		[PUBKY]: defaultPubkyState,
		[EXTERNAL_PUBKY]: { ...defaultPubkyState, sourceApp: 'to.bitkit' },
	};
	beforeEach(() => {
		(getPubkyDataFromStore as jest.Mock).mockImplementation((pubky: string) => pubkys[pubky]);
	});

	it.each<[string, TPubkys]>([
		['became Ring\'s own', { [EXTERNAL_PUBKY]: defaultPubkyState }],
		['was removed', {}],
		['is used from another app', { [EXTERNAL_PUBKY]: { ...defaultPubkyState, sourceApp: 'to.bitkit.dev' } }],
	])('leaves a pubky alone that %s while Ring looked', async (_, now) => {
		(listExternalPubkys as jest.Mock).mockImplementation(async () => {
			(getPubkyDataFromStore as jest.Mock).mockImplementation((pubky: string) => now[pubky]);
			return ok([]);
		});
		const dispatch = jest.fn();

		await pruneMissingExternalPubkys(pubkys, dispatch);

		expect(dispatch).not.toHaveBeenCalled();
		expect(resetGenericPasswordMock).not.toHaveBeenCalled();
		expect(showToast).not.toHaveBeenCalled();
	});

	it('removes adopted pubkys the owning app no longer publishes', async () => {
		(listExternalPubkys as jest.Mock).mockResolvedValue(ok([]));
		const dispatch = jest.fn();

		await pruneMissingExternalPubkys(pubkys, dispatch);

		expect(dispatch).toHaveBeenCalledTimes(1);
		expect(dispatch).toHaveBeenCalledWith({ type: 'pubky/removePubky', payload: EXTERNAL_PUBKY });
		expect(showToast).toHaveBeenCalledTimes(1);
	});

	it('clears the session secrets of pruned pubkys', async () => {
		const sessionSecret = `pubky-session:${EXTERNAL_PUBKY}:session-id`;
		getAllGenericPasswordServicesMock.mockResolvedValue([PUBKY, sessionSecret]);
		(listExternalPubkys as jest.Mock).mockResolvedValue(ok([]));

		await pruneMissingExternalPubkys(pubkys, jest.fn());

		expect(resetGenericPasswordMock).toHaveBeenCalledWith({
			service: sessionSecret,
			accessGroup: 'app.pubkyring',
		});
		expect(resetGenericPasswordMock).not.toHaveBeenCalledWith(expect.objectContaining({ service: PUBKY }));
	});

	it('removes adopted pubkys that only another source app publishes', async () => {
		(listExternalPubkys as jest.Mock).mockResolvedValue(
			ok([{ pubky: EXTERNAL_PUBKY, sourceApp: 'to.bitkit.dev' }]),
		);
		const dispatch = jest.fn();

		await pruneMissingExternalPubkys(pubkys, dispatch);

		expect(dispatch).toHaveBeenCalledWith({ type: 'pubky/removePubky', payload: EXTERNAL_PUBKY });
		expect(showToast).toHaveBeenCalledTimes(1);
	});

	it('keeps adopted pubkys that are still published', async () => {
		(listExternalPubkys as jest.Mock).mockResolvedValue(
			ok([{ pubky: EXTERNAL_PUBKY, sourceApp: 'to.bitkit' }]),
		);
		const dispatch = jest.fn();

		await pruneMissingExternalPubkys(pubkys, dispatch);

		expect(dispatch).not.toHaveBeenCalled();
		expect(showToast).not.toHaveBeenCalled();
	});

	it('removes nothing when the shared store cannot be read', async () => {
		(listExternalPubkys as jest.Mock).mockResolvedValue(err('unavailable'));
		const dispatch = jest.fn();

		await pruneMissingExternalPubkys(pubkys, dispatch);

		expect(dispatch).not.toHaveBeenCalled();
		expect(showToast).not.toHaveBeenCalled();
	});
});

describe('adoptExternalPubky', () => {
	it('leaves a pubky Ring already lists untouched, also when it is adopted during the lookup', async () => {
		(getPubkyDataFromStore as jest.Mock).mockReturnValue(defaultPubkyState);
		const listedDispatch = jest.fn();

		await adoptExternalPubky({ pubky: PUBKY, sourceApp: 'to.bitkit', dispatch: listedDispatch });

		expect(listedDispatch).not.toHaveBeenCalled();

		// Use tapped twice: both calls pass the first check before either lookup finishes.
		const pubkys: TPubkys = {};
		(getPubkyDataFromStore as jest.Mock).mockImplementation((pubky: string) => pubkys[pubky]);
		(getAllPubkysFromStore as jest.Mock).mockImplementation(() => pubkys);
		const dispatch = jest.fn(action => {
			const { type, payload } = action;
			if (type === 'pubky/addPubky') pubkys[payload.pubky] = { ...defaultPubkyState };
			if (type === 'pubky/setPubkyData') Object.assign(pubkys[payload.pubky], payload.data);
			return action;
		});

		await Promise.all([
			adoptExternalPubky({ pubky: EXTERNAL_PUBKY, sourceApp: 'to.bitkit', dispatch }),
			adoptExternalPubky({ pubky: EXTERNAL_PUBKY, sourceApp: 'to.bitkit', dispatch }),
		]);

		expect(Object.keys(pubkys)).toEqual([EXTERNAL_PUBKY]);
		expect(pubkys[EXTERNAL_PUBKY].name).toBe('pubky #1 (Bitkit)');
		expect(dispatch).toHaveBeenCalledTimes(2);
	});

	it('names an adopted pubky with the lowest number Ring pubkys leave free', async () => {
		(getPubkyDataFromStore as jest.Mock).mockReturnValue(undefined);
		(getAllPubkysFromStore as jest.Mock).mockReturnValue({
			first: { ...defaultPubkyState, name: 'pubky #1' },
			third: { ...defaultPubkyState, name: 'pubky #3' },
		});
		const dispatch = jest.fn();

		await adoptExternalPubky({ pubky: EXTERNAL_PUBKY, sourceApp: 'to.bitkit', dispatch });

		expect(dispatch).toHaveBeenLastCalledWith({
			type: 'pubky/setPubkyData',
			payload: {
				pubky: EXTERNAL_PUBKY,
				data: expect.objectContaining({ sourceApp: 'to.bitkit', name: 'pubky #2 (Bitkit)' }),
			},
		});
	});
});
