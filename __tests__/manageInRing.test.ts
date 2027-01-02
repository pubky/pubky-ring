import type { EffectCallback } from 'react';
import { act, renderHook } from '@testing-library/react-native';
import { Alert, AppState } from 'react-native';
import { get } from '@synonymdev/react-native-pubky';
import { err, ok, type Result } from '@synonymdev/result';
import { createInstance } from 'i18next';
import en from '../src/i18n/locales/en.json';
import es from '../src/i18n/locales/es.json';
import { useManageInRingQuestion } from '../src/hooks/useManageInRingQuestion';
import { DeviceAuthError, requireDeviceAuthentication } from '../src/utils/deviceAuth';
import { refreshAuthorizedGrants, showChangedApps } from '../src/utils/authorizedGrants';
import {
	endedDispatchRuns,
	enrolledDispatchApps,
	restoreDispatch,
	resumeDispatch,
	resumeDispatchIfDue,
	settledRevocations,
	showResult,
	signerNow,
	tellEnded,
} from '../src/utils/dispatch';
import {
	findPubkyToAskAbout,
	finishManageInRing,
	loadShownApps,
	manageInRing,
	resumeAllDispatch,
	resumeSkippedDispatch,
	tellReconnects,
} from '../src/utils/manageInRing';
import { checkNetworkConnection } from '../src/utils/helpers';
import { getPubkySigningKey, ownExternalPubky } from '../src/utils/pubky';
import { listBitkitSignerIds } from '../src/utils/sharedPubky';
import { flushStore } from '../src/utils/store-helpers';
import type { DispatchNotice, ISetPubkyData } from '../src/types/pubky';

let mockPubkys: Record<string, ISetPubkyData> = {};
let mockDeepLink = '';
let mockSheetOpen = false;
let mockOpenHome: () => void = () => undefined;

jest.mock('@react-navigation/native', () => ({
	useFocusEffect: (effect: EffectCallback) => {
		mockOpenHome = effect;
	},
	useNavigation: () => ({ isFocused: () => true }),
}));
jest.mock('react-redux', () => ({
	useDispatch: () => jest.fn(),
	useSelector: (select: (state: unknown) => unknown) => select({}),
}));
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('@synonymdev/react-native-pubky', () => ({ get: jest.fn() }));
jest.mock('../src/i18n', () => ({
	__esModule: true,
	default: { t: (key: string, options?: { apps?: string }) => (options?.apps ? `${key}: ${options.apps}` : key) },
}));
jest.mock('../src/sheets/sheetNavigation', () => ({ isSheetOpen: () => mockSheetOpen }));
jest.mock('../src/store/selectors/pubkySelectors', () => ({
	getAllPubkys: () => mockPubkys,
	getDeepLink: () => mockDeepLink,
}));
jest.mock('../src/store/slices/pubkysSlice', () => ({
	addProcessing: (payload: unknown) => ({ type: 'pubky/addProcessing', payload }),
	removeProcessing: (payload: unknown) => ({ type: 'pubky/removeProcessing', payload }),
}));
jest.mock('../src/utils/authorizedGrants', () => ({
	refreshAuthorizedGrants: jest.fn(),
	showChangedApps: jest.fn(),
}));
jest.mock('../src/utils/deviceAuth', () => ({
	DeviceAuthError: class extends Error {
		readonly code = 'cancelled';
	},
	requireDeviceAuthentication: jest.fn(),
}));
jest.mock('../src/utils/dispatch', () => ({
	endedDispatchRuns: jest.fn(),
	enrolledDispatchApps: jest.fn(),
	// An answer about who manages the pubky, except that it leaves it to a run to name what was kept, and to ask
	// native when it was none (`isAnswer`) and revoked apps have yet to go.
	noteStopped: (pubky: string, dispatchNotice: DispatchNotice, isAnswer = true) => {
		const { dispatchKeptUntried, dispatchRevokedApps } = mockPubkys[pubky];
		const dispatchNoticeUnchecked = dispatchKeptUntried || (!isAnswer && !!dispatchRevokedApps) || undefined;
		mockPubkys = { ...mockPubkys, [pubky]: { ...mockPubkys[pubky], dispatchNotice, dispatchNoticeUnchecked } };
	},
	restoreDispatch: jest.fn(),
	resumeDispatch: jest.fn(),
	resumeDispatchIfDue: jest.fn(),
	// Its own tests and those of the consent sheets cover the waiting.
	whenFree: (show: () => void) => show(),
	settledRevocations: jest.fn(() => []),
	showResult: jest.fn(),
	signerNow: jest.fn(),
	tellEnded: jest.fn(),
	toastTime: () => ({ durationMs: 8000 }),
	untoldReconnects: ({ dispatchReconnect = [], dispatchReconnectUntold }: ISetPubkyData) =>
		dispatchReconnectUntold ? dispatchReconnect : [],
}));
jest.mock('../src/utils/helpers', () => ({ checkNetworkConnection: jest.fn() }));
jest.mock('../src/utils/pubky', () => ({
	getPubkySigningKey: jest.fn(),
	ownExternalPubky: jest.fn(),
	truncatePubky: (pubky: string) => pubky,
}));
jest.mock('../src/utils/sharedPubky', () => ({ listBitkitSignerIds: jest.fn() }));
jest.mock('../src/utils/store-helpers', () => ({
	canManagePubkyGrantsFromStore: () => true,
	flushStore: jest.fn(async () => undefined),
	getAllPubkysFromStore: () => mockPubkys,
	getPubkyDataFromStore: (pubky: string) => mockPubkys[pubky],
	getStore: () => ({}),
	setPubkyDataInStore: (pubky: string, data: ISetPubkyData) => {
		mockPubkys = { ...mockPubkys, [pubky]: { ...mockPubkys[pubky], ...data } };
	},
}));

const read = jest.mocked(get);
const connected = jest.mocked(checkNetworkConnection);
const shared = jest.mocked(listBitkitSignerIds);
const own = jest.mocked(ownExternalPubky);
const restore = jest.mocked(restoreDispatch);
const resume = jest.mocked(resumeDispatch);
const resumeIfDue = jest.mocked(resumeDispatchIfDue);
const load = jest.mocked(refreshAuthorizedGrants);
const showChanges = jest.mocked(showChangedApps);

const dispatch = jest.fn();
const BITKIT = 'ab'.repeat(16);
const base64Url = (bytes: Buffer): string => bytes.toString('base64url');
/** The public record of a pubky whose signer has this ID. */
const record = (signerId: string): string => {
	const body = {
		v: 1,
		kind: 'pubky-dispatch.identity',
		signer: base64Url(Buffer.from(signerId, 'hex')),
		apps: [],
		policy: { note: 'ñ' },
	};
	return JSON.stringify({ body: base64Url(Buffer.from(JSON.stringify(body))), sig: 'x' });
};

beforeEach(() => {
	jest.clearAllMocks();
	// The user is in Ring when they tap.
	AppState.currentState = 'active';
	mockPubkys = { 'pk:abc': {} };
	shared.mockResolvedValue([BITKIT]);
	read.mockResolvedValue(ok(record(BITKIT)));
	jest.mocked(requireDeviceAuthentication).mockResolvedValue(false);
	jest.mocked(getPubkySigningKey).mockResolvedValue(ok('secret'));
	jest.mocked(signerNow).mockResolvedValue(BITKIT);
	own.mockResolvedValue(ok('copy'));
	restore.mockResolvedValue(ok(undefined));
	resume.mockResolvedValue(ok(true));
	resumeIfDue.mockResolvedValue(false);
	load.mockResolvedValue(ok({ grants: [], sessionId: 's' }));
	showChanges.mockResolvedValue(undefined);
	connected.mockResolvedValue(true);
});

describe('findPubkyToAskAbout', () => {
	it('finds the pubky the Bitkit on this phone manages, and leaves the button on its page', async () => {
		expect(await findPubkyToAskAbout()).toBe('pk:abc');
		expect(shared).toHaveBeenCalledWith('abc');
		expect(read).toHaveBeenCalledWith('pubky://abc/pub/pubky-dispatch/v1/identity.json');
		expect(mockPubkys['pk:abc']).toEqual({ dispatchNotice: 'other' });
	});

	it('leaves it to a run to name what was kept', async () => {
		mockPubkys = { 'pk:abc': { dispatchKeptUntried: true } };
		await findPubkyToAskAbout();
		expect(mockPubkys['pk:abc']).toMatchObject({ dispatchNotice: 'other', dispatchNoticeUnchecked: true });
	});

	it('has a run ask native while a revoked app has yet to go', async () => {
		const dispatchRevokedApps = [{ clientId: 'shop.example', grantIds: ['own'] }];
		mockPubkys = { 'pk:abc': { dispatchRevokedApps } };
		await findPubkyToAskAbout();
		expect(mockPubkys['pk:abc']).toEqual({
			dispatchNotice: 'other',
			dispatchNoticeUnchecked: true,
			dispatchRevokedApps,
		});
	});

	it('has a run still ask who manages the pubky when one was to: the record alone does not settle that', async () => {
		mockPubkys = { 'pk:abc': { dispatchNotice: 'other', dispatchNoticeUnchecked: true } };
		expect(await findPubkyToAskAbout()).toBe('pk:abc');
		expect(mockPubkys['pk:abc']).toEqual({ dispatchNotice: 'other', dispatchNoticeUnchecked: true });
	});

	it.each(['retry', 'clock', 'failed', 'lost'] as const)('leaves another notice alone (%s)', async dispatchNotice => {
		mockPubkys = { 'pk:abc': { dispatchNotice } };
		expect(await findPubkyToAskAbout()).toBe('pk:abc');
		expect(mockPubkys['pk:abc']).toEqual({ dispatchNotice });
	});

	it('finds it when Bitkit shares its ID in capitals', async () => {
		shared.mockResolvedValue([BITKIT.toUpperCase()]);
		expect(await findPubkyToAskAbout()).toBe('pk:abc');
	});

	it('reads nothing online while Bitkit shares no ID', async () => {
		shared.mockResolvedValue([]);
		expect(await findPubkyToAskAbout()).toBeUndefined();
		expect(read).not.toHaveBeenCalled();
	});

	it.each([
		['another phone manages it', ok(record('cd'.repeat(16)))],
		['Ring is offline', err('offline')],
		['the record is unreadable', ok('not found')],
		['the record has another form', ok('{"body":"e30"}')],
	])('finds nothing when %s', async (_, file) => {
		read.mockResolvedValue(file as Awaited<ReturnType<typeof get>>);
		expect(await findPubkyToAskAbout()).toBeUndefined();
		expect(mockPubkys['pk:abc']).toEqual({});
	});

	it.each([
		['was deleted', {}],
		['was taken over from its page', { 'pk:abc': { manageInRingAsked: true } }],
	])('leaves a pubky alone that %s while Ring looked', async (_, pubkys) => {
		read.mockImplementation(async () => {
			mockPubkys = pubkys;
			return ok(record(BITKIT));
		});
		expect(await findPubkyToAskAbout()).toBeUndefined();
		expect(mockPubkys).toEqual(pubkys);
	});

	it('finds one made in Bitkit, too, whose page has the button anyway', async () => {
		mockPubkys = { made: { sourceApp: 'to.bitkit' } };
		expect(await findPubkyToAskAbout()).toBe('made');
		expect(mockPubkys).toEqual({ made: { sourceApp: 'to.bitkit' } });
	});

	it('skips one asked about before, also one made in Bitkit', async () => {
		mockPubkys = {
			asked: { manageInRingAsked: true },
			made: { sourceApp: 'to.bitkit', manageInRingAsked: true },
			next: {},
		};
		expect(await findPubkyToAskAbout()).toBe('next');
		expect(shared.mock.calls).toEqual([['next']]);
	});
});

describe('manageInRing', () => {
	it('takes the pubky over and never asks about it again', async () => {
		await manageInRing('pk:abc', dispatch);
		expect(restore).toHaveBeenCalledWith('pk:abc', 'secret', 'takeOver', undefined);
		expect(mockPubkys['pk:abc'].manageInRingAsked).toBe(true);
		expect(showResult).not.toHaveBeenCalled();
		expect(dispatch.mock.calls.map(([action]) => action.type)).toEqual([
			'pubky/addProcessing',
			'pubky/removeProcessing',
		]);
		expect(await findPubkyToAskAbout()).toBeUndefined();
	});

	it.each([
		['goes through', ok(true)],
		['fails', err<boolean>(new Error('dispatch-pending/retry: offline'))],
	])('sends what was kept while another one managed it, and loads the apps again when that %s', async (_, sent) => {
		const run = Promise.withResolvers<Result<boolean>>();
		resume.mockReturnValueOnce(run.promise);
		await manageInRing('pk:abc', dispatch);
		expect(resume.mock.calls).toEqual([['pk:abc', 'secret']]);
		expect(refreshAuthorizedGrants).not.toHaveBeenCalled();
		run.resolve(sent);
		await new Promise(resolve => setImmediate(resolve));
		expect(load.mock.calls).toEqual([
			[{ pubky: 'pk:abc', dispatch, forceReload: true }],
		]);
		expect(showResult).not.toHaveBeenCalled();
	});

	it('only starts a lost account again when the button said so, whatever Ring finds out meanwhile', async () => {
		mockPubkys = { 'pk:abc': { dispatchNotice: 'lost' } };
		jest.mocked(requireDeviceAuthentication).mockImplementationOnce(async () => {
			mockPubkys = { 'pk:abc': { ...mockPubkys['pk:abc'], dispatchNotice: 'other' } };
			return true;
		});
		await manageInRing('pk:abc', dispatch, 'start');
		expect(restore.mock.calls).toEqual([['pk:abc', 'secret', 'start', undefined]]);
		// Nobody asked yet whether Ring should manage it instead of Bitkit.
		expect(await findPubkyToAskAbout()).toBe('pk:abc');
	});

	it('notes whose place it takes, should it have to go on later', async () => {
		restore.mockImplementationOnce(async () => {
			expect(mockPubkys['pk:abc'].dispatchTakeOverFrom).toBe(BITKIT);
			return ok(undefined);
		});
		await manageInRing('pk:abc', dispatch);
		expect(restore).toHaveBeenCalledTimes(1);
		expect(showResult).not.toHaveBeenCalled();

		// That one is another one now, or can't be read.
		jest.mocked(signerNow).mockResolvedValue(undefined);
		await manageInRing('pk:abc', dispatch);
		expect(mockPubkys['pk:abc'].dispatchTakeOverFrom).toBeUndefined();
	});

	it('asks for that when the user taps, before the device authentication', async () => {
		jest.mocked(requireDeviceAuthentication).mockImplementationOnce(async () => {
			expect(signerNow).toHaveBeenCalledWith('pk:abc');
			return true;
		});
		await manageInRing('pk:abc', dispatch);
		expect(restore).toHaveBeenCalledTimes(1);
	});

	it('takes nobody\'s place to start a lost account again', async () => {
		mockPubkys = { 'pk:abc': { dispatchNotice: 'lost' } };
		await manageInRing('pk:abc', dispatch, 'start');
		expect(signerNow).not.toHaveBeenCalled();
		expect(mockPubkys['pk:abc']).toEqual({ dispatchNotice: 'lost' });
	});

	describe('for a pubky made in Bitkit', () => {
		beforeEach(() => {
			mockPubkys = { 'pk:abc': { sourceApp: 'to.bitkit' } };
		});

		it('has the pubky become Ring\'s own first, and signs with that key', async () => {
			await manageInRing('pk:abc', dispatch);
			expect(own.mock.calls).toEqual([['pk:abc', 'to.bitkit', BITKIT, dispatch]]);
			expect(getPubkySigningKey).not.toHaveBeenCalled();
			expect(restore.mock.calls).toEqual([['pk:abc', 'copy', 'takeOver', undefined]]);
		});

		it('leaves it as it was when that fails', async () => {
			own.mockResolvedValueOnce(err(new Error('manageInRing.failed')));
			await manageInRing('pk:abc', dispatch);
			expect(restore).not.toHaveBeenCalled();
			expect(mockPubkys['pk:abc']).toEqual({ sourceApp: 'to.bitkit' });
			expect(showResult).toHaveBeenCalledTimes(1);
		});

		it('leaves it as it was when the user cancels the device authentication', async () => {
			jest.mocked(requireDeviceAuthentication).mockRejectedValueOnce(new DeviceAuthError('cancelled'));
			await manageInRing('pk:abc', dispatch);
			expect(own).not.toHaveBeenCalled();
			expect(mockPubkys['pk:abc']).toEqual({ sourceApp: 'to.bitkit' });
		});

		it('takes the key that Ring has when the user imported it meanwhile', async () => {
			jest.mocked(requireDeviceAuthentication).mockImplementationOnce(async () => {
				mockPubkys = { 'pk:abc': {} };
				return true;
			});
			await manageInRing('pk:abc', dispatch);
			expect(own).not.toHaveBeenCalled();
			expect(restore.mock.calls).toEqual([['pk:abc', 'secret', 'takeOver', undefined]]);
		});
	});

	it('ignores a second tap while the first one goes on', async () => {
		await Promise.all([manageInRing('pk:abc', dispatch), manageInRing('pk:abc', dispatch)]);
		expect(requireDeviceAuthentication).toHaveBeenCalledTimes(1);
		expect(restore).toHaveBeenCalledTimes(1);
		await manageInRing('pk:abc', dispatch);
		expect(restore).toHaveBeenCalledTimes(2);
	});

	it('shows why it failed', async () => {
		mockPubkys = { 'pk:abc': { name: 'Anna' } };
		restore.mockResolvedValue(err(new Error('manageInRing.failed')));
		await manageInRing('pk:abc', dispatch);
		expect(showResult).toHaveBeenCalledWith({
			type: 'error',
			title: 'Anna',
			description: 'manageInRing.failed',
			durationMs: 8000,
		});
		expect(resume).not.toHaveBeenCalled();
		expect(dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'pubky/removeProcessing' }));
	});

	it('does nothing when the user cancels the device authentication', async () => {
		jest.mocked(requireDeviceAuthentication).mockRejectedValue(new DeviceAuthError('cancelled'));
		await manageInRing('pk:abc', dispatch);
		expect(restore).not.toHaveBeenCalled();
		expect(showResult).not.toHaveBeenCalled();
	});

	describe.each(['takeOver', 'start'] as const)('when that would disconnect apps (%s)', request => {
		const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
		const settle = (): Promise<unknown> => new Promise(resolve => setImmediate(resolve));
		const losing = (...lost: string[]) => ok({ lost, survey: `without ${lost}` });
		/** Tap the button, up to the question. */
		const tap = async (): Promise<{ isDone: () => boolean }> => {
			let done = false;
			manageInRing('pk:abc', dispatch, request).then(() => {
				done = true;
			});
			await settle();
			return { isDone: () => done };
		};
		const press = async (key: string): Promise<void> => {
			alert.mock.lastCall?.[2]?.find(button => button.text === key)?.onPress?.();
			await settle();
		};
		const failed = { type: 'error', title: 'Anna', description: 'manageInRing.failed', durationMs: 8000 };

		beforeEach(() => {
			mockPubkys = { 'pk:abc': { name: 'Anna', dispatchNotice: request === 'start' ? 'lost' : 'other' } };
			mockDeepLink = '';
			mockSheetOpen = false;
			AppState.currentState = 'active';
			restore.mockResolvedValueOnce(losing('shop.example', 'to.bitkit'));
		});
		afterEach(() => {
			restore.mockReset();
		});

		it('asks first, and names the pubky and the apps', async () => {
			const { isDone } = await tap();
			expect(alert.mock.calls).toEqual([
				['Anna', 'manageInRing.losesApps: shop.example, to.bitkit', expect.any(Array), expect.any(Object)],
			]);
			expect(alert.mock.lastCall?.[2]?.map(({ text, style }) => [text, style])).toEqual([
				['manageInRing.later', 'cancel'],
				['manageInRing.confirm', undefined],
			]);
			expect(restore.mock.calls).toEqual([['pk:abc', 'secret', request, undefined]]);
			expect(resume).not.toHaveBeenCalled();
			expect(showResult).not.toHaveBeenCalled();
			expect(isDone()).toBe(false);
			await press('manageInRing.later');
		});

		it('shows no name of an app that could pass for something else', async () => {
			restore.mockReset().mockResolvedValueOnce(losing('shop\u202e.example'));
			await tap();
			expect(alert.mock.lastCall?.[1]).toBe('manageInRing.losesApps: shop\\u{202E}.example');
			await press('manageInRing.later');
		});

		it('goes on after a yes with exactly what was shown, and reads the key again for that', async () => {
			const { isDone } = await tap();
			expect(getPubkySigningKey).toHaveBeenCalledTimes(1);
			jest.mocked(getPubkySigningKey).mockResolvedValueOnce(ok('read again'));
			restore.mockResolvedValueOnce(ok(undefined));
			await press('manageInRing.confirm');
			expect(restore.mock.calls.slice(1)).toEqual([['pk:abc', 'read again', request, 'without shop.example,to.bitkit']]);
			expect(resume.mock.calls).toEqual([['pk:abc', 'read again']]);
			// Once for each tap.
			expect(requireDeviceAuthentication).toHaveBeenCalledTimes(1);
			expect(signerNow).toHaveBeenCalledTimes(request === 'start' ? 0 : 1);
			expect(alert).toHaveBeenCalledTimes(1);
			expect(showResult).not.toHaveBeenCalled();
			expect(isDone()).toBe(true);
		});

		it('asks anew when that changed meanwhile, and never takes the yes from before for it', async () => {
			await tap();
			restore.mockResolvedValueOnce(losing('shop.example', 'new.example'));
			await press('manageInRing.confirm');
			expect(alert).toHaveBeenCalledTimes(2);
			expect(alert.mock.lastCall?.[1]).toBe('manageInRing.losesApps: shop.example, new.example');
			expect(restore).toHaveBeenCalledTimes(2);

			restore.mockResolvedValueOnce(ok(undefined));
			await press('manageInRing.confirm');
			expect(restore.mock.calls.map(([, , , confirmed]) => confirmed)).toEqual([
				undefined,
				'without shop.example,to.bitkit',
				'without shop.example,new.example',
			]);
		});

		it.each<[string, () => void | Promise<void>]>([
			['"Not now"', () => press('manageInRing.later')],
			// Android: the back button, or another alert that takes its place.
			['closing it', () => alert.mock.lastCall?.[3]?.onDismiss?.()],
		])('takes %s as a no, and the next tap asks again', async (_, decline) => {
			const { isDone } = await tap();
			const before = mockPubkys;
			await decline();
			await settle();
			expect(isDone()).toBe(true);
			expect(restore).toHaveBeenCalledTimes(1);
			expect(resume).not.toHaveBeenCalled();
			expect(showResult).not.toHaveBeenCalled();
			expect(mockPubkys).toBe(before);
			expect(dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'pubky/removeProcessing' }));

			restore.mockResolvedValueOnce(losing('shop.example'));
			await tap();
			expect(alert).toHaveBeenCalledTimes(2);
			expect(restore.mock.lastCall?.[3]).toBeUndefined();
			await press('manageInRing.later');
		});

		it('has the back button close it on Android', async () => {
			await tap();
			expect(alert.mock.lastCall?.[3]?.cancelable).toBe(true);
			await press('manageInRing.later');
		});

		it('asks once however often the user taps', async () => {
			await tap();
			await tap();
			expect(alert).toHaveBeenCalledTimes(1);
			expect(restore).toHaveBeenCalledTimes(1);
			restore.mockResolvedValueOnce(ok(undefined));
			await Promise.all([press('manageInRing.confirm'), press('manageInRing.confirm')]);
			expect(restore).toHaveBeenCalledTimes(2);
		});

		// Titled with the pubky's name, so that it doesn't read as the failure of an app's request.
		it.each<[string, () => void, string]>([
			['an app sent a request', () => (mockDeepLink = 'pubkyauth://'), 'Anna'],
			['that request is open, or another sheet', () => (mockSheetOpen = true), 'Anna'],
			['the pubky was deleted', () => (mockPubkys = {}), 'common.error'],
		])('asks nothing when %s meanwhile, and says what it says of any failure', async (_, given, title) => {
			restore.mockReset().mockImplementationOnce(async () => {
				given();
				return losing('shop.example');
			});
			const { isDone } = await tap();
			expect(alert).not.toHaveBeenCalled();
			expect(restore).toHaveBeenCalledTimes(1);
			expect(jest.mocked(showResult).mock.calls).toEqual([[{ ...failed, title }]]);
			expect(isDone()).toBe(true);
		});

		it.each(['inactive', 'background'] as const)(
			'says why only once Ring is active again when it was %s meanwhile',
			async away => {
				const remove = jest.fn();
				const listen = jest.mocked(AppState.addEventListener);
				listen.mockReturnValueOnce({ remove } as unknown as ReturnType<typeof AppState.addEventListener>);
				restore.mockReset().mockImplementationOnce(async () => {
					AppState.currentState = away;
					return losing('shop.example');
				});
				const { isDone } = await tap();
				expect(isDone()).toBe(true);
				expect(showResult).not.toHaveBeenCalled();

				const [, onChange] = listen.mock.lastCall ?? [];
				AppState.currentState = 'active';
				onChange?.('active');
				expect(jest.mocked(showResult).mock.calls).toEqual([[failed]]);
				expect(remove).toHaveBeenCalled();
			},
		);

		it.each([
			['native fails', () => restore.mockResolvedValueOnce(err(new Error('manageInRing.failed')))],
			['the key is gone', () => jest.mocked(getPubkySigningKey).mockResolvedValueOnce(err('manageInRing.failed'))],
		])('shows why it failed after a yes when %s, and asks nothing', async (_, given) => {
			const { isDone } = await tap();
			given();
			await press('manageInRing.confirm');
			expect(jest.mocked(showResult).mock.calls).toEqual([[failed]]);
			expect(alert).toHaveBeenCalledTimes(1);
			expect(resume).not.toHaveBeenCalled();
			expect(isDone()).toBe(true);
		});
	});

	it('says that a pubky cannot be restored in the agreed words', () => {
		expect(en.auth.dispatchRefused.restore).toBe(
			'Ring can’t restore this pubky’s app connections. You can set it up again, but you’ll need to reconnect your apps.',
		);
		expect(es.auth.dispatchRefused.restore).toBe(
			'Ring no puede restaurar las conexiones de este pubky con sus apps. Puedes configurarlo de nuevo, pero tendrás que volver a conectar tus apps.',
		);
	});

	it('says what it found and what follows, and not that anything is disconnected yet', async () => {
		const i18n = createInstance();
		await i18n.init({ resources: { en: { translation: en }, es: { translation: es } }, interpolation: { escapeValue: false } });
		const textOf = (lng: string, ...apps: string[]): string =>
			i18n.t('manageInRing.losesApps', { lng, count: apps.length, apps: apps.join(', ') });
		expect(textOf('en', 'a.example')).toBe(
			'Ring couldn’t find a way to keep this app connected: a.example. If you continue, you’ll need to connect it again. If you choose “Not now”, your apps stay connected, and Ring still keeps its own copy of this pubky. Manage this pubky in Ring anyway?',
		);
		expect(textOf('en', 'a.example', 'b.example')).toBe(
			'Ring couldn’t find a way to keep these apps connected: a.example, b.example. If you continue, you’ll need to connect them again. If you choose “Not now”, your apps stay connected, and Ring still keeps its own copy of this pubky. Manage this pubky in Ring anyway?',
		);
		expect(textOf('es', 'a.example')).toBe(
			'Ring no encontró la forma de mantener conectada esta app: a.example. Si continúas, tendrás que conectarla de nuevo. Si eliges «Ahora no», tus apps siguen conectadas y Ring conserva su propia copia de este pubky. ¿Gestionar este pubky en Ring de todos modos?',
		);
		expect(textOf('es', 'a.example', 'b.example')).toBe(
			'Ring no encontró la forma de mantener conectadas estas apps: a.example, b.example. Si continúas, tendrás que conectarlas de nuevo. Si eliges «Ahora no», tus apps siguen conectadas y Ring conserva su propia copia de este pubky. ¿Gestionar este pubky en Ring de todos modos?',
		);
	});
});

describe('tellReconnects', () => {
	const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
	const untold = (...dispatchReconnect: string[]): ISetPubkyData => ({ dispatchReconnect, dispatchReconnectUntold: true });
	const close = (): void => alert.mock.lastCall?.[2]?.[0].onPress?.();
	beforeEach(() => {
		mockPubkys = { 'pk:other': { dispatchReconnect: ['old.example'] }, 'pk:abc': untold('shop.example', 'to.bitkit') };
		mockDeepLink = '';
		mockSheetOpen = false;
		AppState.currentState = 'active';
	});

	it('names the apps once, and "OK" changes nothing', () => {
		expect(tellReconnects()).toBe(true);
		expect(alert.mock.calls).toEqual([
			[
				'manageInRing.reconnectTitle',
				'manageInRing.reconnect: shop.example, to.bitkit',
				[{ text: 'common.ok', onPress: expect.any(Function) }],
				{ onDismiss: expect.any(Function) },
			],
		]);
		// Counts from now on, should Ring be closed instead of an answer.
		const said = { 'pk:other': { dispatchReconnect: ['old.example'] }, 'pk:abc': { dispatchReconnect: ['shop.example', 'to.bitkit'] } };
		expect(mockPubkys).toEqual(said);
		expect(flushStore).toHaveBeenCalledTimes(1);

		close();
		expect(mockPubkys).toEqual(said);
		expect(tellReconnects()).toBe(false);
		expect(alert).toHaveBeenCalledTimes(1);
		expect([restore, resume, dispatch].map(mock => mock.mock.calls.length)).toEqual([0, 0, 0]);
	});

	it('shows no name of an app that could pass for something else', () => {
		mockPubkys = { 'pk:abc': untold('shop\u202e.example') };
		tellReconnects();
		expect(alert.mock.lastCall?.[1]).toBe('manageInRing.reconnect: shop\\u{202E}.example');
		close();
	});

	it.each<[string, () => void]>([
		['an app sent a request', () => (mockDeepLink = 'pubkyauth://')],
		['Ring is inactive', () => (AppState.currentState = 'inactive')],
		['Ring is in the background', () => (AppState.currentState = 'background')],
	])('waits for the next time when %s', (_, given) => {
		const before = mockPubkys;
		given();
		expect(tellReconnects()).toBe(false);
		expect(alert).not.toHaveBeenCalled();
		expect(mockPubkys).toBe(before);

		mockDeepLink = '';
		AppState.currentState = 'active';
		expect(tellReconnects()).toBe(true);
		close();
	});

	it('never comes over the question whether to disconnect apps', async () => {
		const settle = (): Promise<unknown> => new Promise(resolve => setImmediate(resolve));
		mockPubkys = { ...mockPubkys, 'pk:asked': { name: 'Anna' } };
		restore.mockResolvedValueOnce(ok({ lost: ['shop.example'], survey: 's' }));
		manageInRing('pk:asked', dispatch);
		await settle();
		expect(tellReconnects()).toBe(false);
		expect(alert).toHaveBeenCalledTimes(1);

		close();
		await settle();
		expect(tellReconnects()).toBe(true);
		expect(alert).toHaveBeenCalledTimes(2);
		close();
	});

	it('goes on with the next pubky after "OK", or when another alert took its place', () => {
		mockPubkys = { 'pk:abc': untold('shop.example'), 'pk:next': untold('to.bitkit'), 'pk:last': untold('new.example') };
		const onClose = jest.fn();
		tellReconnects(onClose);
		expect(tellReconnects()).toBe(false);
		expect(onClose).not.toHaveBeenCalled();
		close();
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(tellReconnects()).toBe(true);
		alert.mock.lastCall?.[3]?.onDismiss?.();
		expect(tellReconnects()).toBe(true);
		close();
		expect(alert.mock.calls.map(([, message]) => message)).toEqual(
			['shop.example', 'to.bitkit', 'new.example'].map(app => `manageInRing.reconnect: ${app}`),
		);
	});

	it('uses the approved texts', async () => {
		const i18n = createInstance();
		await i18n.init({ resources: { en: { translation: en }, es: { translation: es } }, interpolation: { escapeValue: false } });
		const textOf = (lng: string, ...apps: string[]): string =>
			i18n.t('manageInRing.reconnect', { lng, count: apps.length, apps: apps.join(', ') });
		expect([en.manageInRing.reconnectTitle, es.manageInRing.reconnectTitle]).toEqual([
			'Reconnect your apps',
			'Vuelve a conectar tus apps',
		]);
		expect(textOf('en', 'Bitkit', 'Pubky App')).toBe(
			'Ring couldn’t keep these apps connected: Bitkit, Pubky App. You’ll need to connect them again.',
		);
		expect(textOf('en', 'Bitkit')).toBe(
			'Ring couldn’t keep this app connected: Bitkit. You’ll need to connect it again.',
		);
		expect(textOf('es', 'Bitkit', 'Pubky App')).toBe(
			'Ring no pudo mantener conectadas estas apps: Bitkit, Pubky App. Tendrás que conectarlas de nuevo.',
		);
		expect(textOf('es', 'Bitkit')).toBe(
			'Ring no pudo mantener conectada esta app: Bitkit. Tendrás que conectarla de nuevo.',
		);
	});
});

describe('one alert at a time', () => {
	const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
	const settle = (): Promise<unknown> => new Promise(resolve => setImmediate(resolve));
	const losing = ok({ lost: ['shop.example'], survey: 's' });
	const untold: ISetPubkyData = { dispatchReconnect: ['to.bitkit'], dispatchReconnectUntold: true };
	const QUESTION = 'manageInRing.losesApps: shop.example';
	const NOTICE = 'manageInRing.reconnect: to.bitkit';
	const ABOUT_BITKIT = 'manageInRing.question';
	const shown = (): unknown[] => alert.mock.calls.map(([, message]) => message);
	/** Tap the first button, which changes nothing. */
	const close = async (at = alert.mock.calls.length - 1): Promise<void> => {
		alert.mock.calls[at]?.[2]?.[0].onPress?.();
		await settle();
	};
	const openHome = async (): Promise<void> => {
		renderHook(() => useManageInRingQuestion());
		await act(async () => {
			mockOpenHome();
			await settle();
		});
	};
	/** Tap the button on the page of a pubky, up to the question. */
	const ask = async (request?: 'start'): Promise<void> => {
		restore.mockResolvedValueOnce(losing);
		manageInRing('pk:tapped', dispatch, request);
		await settle();
	};
	beforeEach(() => {
		mockPubkys = { 'pk:tapped': { name: 'Anna', manageInRingAsked: true }, 'pk:bitkit': {}, 'pk:lost': { manageInRingAsked: true } };
		mockDeepLink = '';
		mockSheetOpen = false;
		AppState.currentState = 'active';
	});
	afterEach(async () => {
		for (let at = 0; at < alert.mock.calls.length; at++) await close(at);
		restore.mockReset();
	});

	it.each<[string, 'start' | undefined, string, () => unknown]>([
		['the notice', undefined, NOTICE, () => tellReconnects()],
		['the notice', 'start', NOTICE, () => tellReconnects()],
		['the question about Bitkit', undefined, ABOUT_BITKIT, openHome],
	])('leaves %s to be read: a question that comes then is a failure (%s)', async (_, request, open, show) => {
		if (open === NOTICE) mockPubkys = { ...mockPubkys, 'pk:lost': { ...mockPubkys['pk:lost'], ...untold } };
		await show();
		expect(shown()).toEqual([open]);
		await ask(request);
		expect(shown()).toEqual([open]);
		expect(jest.mocked(showResult).mock.calls).toEqual([
			[{ type: 'error', title: 'Anna', description: 'manageInRing.failed', durationMs: 8000 }],
		]);
		expect(restore.mock.calls.map(([, , , confirmed]) => confirmed)).toEqual([undefined]);

		await close();
		await ask(request);
		expect(shown()).toEqual([open, QUESTION]);
	});

	it('also when the question would come anew after a yes', async () => {
		await ask();
		mockPubkys = { ...mockPubkys, 'pk:lost': untold };
		restore.mockImplementationOnce(async () => {
			expect(tellReconnects()).toBe(true);
			return losing;
		});
		alert.mock.lastCall?.[2]?.[1].onPress?.();
		await settle();
		expect(shown()).toEqual([QUESTION, NOTICE]);
		expect(showResult).toHaveBeenCalledTimes(1);
		expect(restore).toHaveBeenCalledTimes(2);
	});

	it.each<[string, () => Promise<void>]>([
		['is open already', async () => {
			await ask();
			await openHome();
		}],
		['comes while that is saved', async () => {
			jest.mocked(flushStore).mockImplementationOnce(() => ask());
			await openHome();
		}],
	])('has the question about Bitkit wait for the next time when the other one %s', async (_, meet) => {
		await meet();
		expect(shown()).toEqual([QUESTION]);
		expect(mockPubkys['pk:bitkit'].manageInRingAsked).toBeFalsy();
		await close();
		expect(shown()).toEqual([QUESTION]);
		await openHome();
		expect(shown()).toEqual([QUESTION, ABOUT_BITKIT]);
		expect(mockPubkys['pk:bitkit'].manageInRingAsked).toBe(true);
	});

	it('has the notice wait for the question about Bitkit', async () => {
		await openHome();
		mockPubkys = { ...mockPubkys, 'pk:lost': untold };
		expect(tellReconnects()).toBe(false);
		await close();
		expect(tellReconnects()).toBe(true);
		expect(shown()).toEqual([ABOUT_BITKIT, NOTICE]);
	});

	it.each<[string, (finish: () => void) => void]>([
		['looks for a pubky to ask about', finish => {
			read.mockImplementationOnce(async () => {
				finish();
				return ok(record(BITKIT));
			});
		}],
		['notes that it asks', finish => {
			jest.mocked(flushStore).mockImplementationOnce(async () => finish());
		}],
	])('says first what the start of a lost account brings while Ring %s', async (_, during) => {
		during(() => (mockPubkys = { ...mockPubkys, 'pk:lost': { ...mockPubkys['pk:lost'], ...untold } }));
		await openHome();
		expect(shown()).toEqual([NOTICE]);
		expect(mockPubkys['pk:bitkit'].manageInRingAsked).toBeFalsy();
		await close();
		await openHome();
		expect(shown()).toEqual([NOTICE, ABOUT_BITKIT]);
	});

	it('counts an alert as closed once, whatever else closes it later', async () => {
		mockPubkys = { 'pk:abc': untold, 'pk:next': untold, 'pk:last': untold };
		const onClose = jest.fn();
		tellReconnects(onClose);
		await close(0);
		expect(tellReconnects()).toBe(true);
		await close(0);
		alert.mock.calls[0]?.[3]?.onDismiss?.();
		expect(onClose).toHaveBeenCalledTimes(1);
		// The second one is still open.
		expect(tellReconnects()).toBe(false);
		await close(1);
		expect(tellReconnects()).toBe(true);
	});
});

it('leaves a stopped take-over for the next start while the phone is offline', async () => {
	const stopped = { 'pk:abc': { dispatchNotice: 'takeover-failed' as const } };
	mockPubkys = stopped;
	connected.mockResolvedValueOnce(false);
	await finishManageInRing(dispatch);
	expect(resume).not.toHaveBeenCalled();
	expect(mockPubkys).toEqual(stopped);

	await finishManageInRing(dispatch);
	expect(resume.mock.calls).toEqual([['pk:abc', 'secret']]);
});

it.each([
	['went through', ok(true)],
	['failed', err<boolean>(new Error('dispatch-pending/retry: offline'))],
])('shows in the list what a take-over changed that %s at the start', async (_, result) => {
	mockPubkys = { fine: {}, stopped: { dispatchNotice: 'takeover-failed' } };
	const run = Promise.withResolvers<Result<boolean>>();
	resume.mockReturnValueOnce(run.promise);
	const finished = finishManageInRing(dispatch);
	await new Promise(resolve => setImmediate(resolve));
	expect(showChanges).not.toHaveBeenCalled();
	run.resolve(result);
	await finished;
	expect(showChanges.mock.calls).toEqual([['stopped', dispatch]]);
});

it('goes on at the start only with what the user asked for', async () => {
	mockPubkys = {
		other: { dispatchNotice: 'other' },
		stopped: { dispatchNotice: 'takeover-failed' },
		fine: {},
		next: { dispatchNotice: 'takeover-failed' },
		// The Dispatch lost its account: only another tap starts it again.
		lost: { dispatchNotice: 'lost' },
		// Bitkit signs for it, whatever is noted.
		made: { dispatchNotice: 'takeover-failed', sourceApp: 'to.bitkit' },
	};
	resume.mockRejectedValueOnce(new Error('no store'));
	await finishManageInRing(dispatch);
	expect(resume.mock.calls).toEqual([
		['stopped', 'secret'],
		['next', 'secret'],
	]);
	expect(restore).not.toHaveBeenCalled();
});

describe('loadShownApps', () => {
	const enrolled = jest.mocked(enrolledDispatchApps);
	const once = { pubky: 'pk:abc', dispatch, forceReload: true };
	beforeEach(() => {
		enrolled.mockResolvedValue({ apps: ['bitkit.to'], isComplete: true });
		// An earlier test leaves an answer unused.
		jest.mocked(endedDispatchRuns).mockReset();
	});

	it('loads the list, then has a run drop the apps that left and shows that', async () => {
		const run = Promise.withResolvers<boolean>();
		resumeIfDue.mockReturnValueOnce(run.promise);
		// One that ends while the list loads counts.
		jest.mocked(endedDispatchRuns).mockReturnValueOnce(3).mockReturnValueOnce(4);
		const shown = loadShownApps('pk:abc', dispatch);
		await new Promise(resolve => setImmediate(resolve));
		expect(load.mock.calls).toEqual([[once]]);
		expect(resumeIfDue.mock.calls).toEqual([['pk:abc', getPubkySigningKey, true, 3]]);
		expect(showChanges).not.toHaveBeenCalled();
		run.resolve(true);
		await shown;
		expect(showChanges.mock.calls).toEqual([['pk:abc', dispatch]]);
		expect(load).toHaveBeenCalledTimes(1);
	});

	it('shows, too, that a run which ended while the list loaded dropped the only app', async () => {
		jest.mocked(endedDispatchRuns).mockReturnValueOnce(3).mockReturnValueOnce(4);
		enrolled.mockResolvedValue({ apps: [], isComplete: true });
		resumeIfDue.mockResolvedValueOnce(true);
		await loadShownApps('pk:abc', dispatch);
		expect(resumeIfDue.mock.calls).toEqual([['pk:abc', getPubkySigningKey, true, 3]]);
		expect(showChanges.mock.calls).toEqual([['pk:abc', dispatch]]);
	});

	it('looks for no change when no run is due', async () => {
		await loadShownApps('pk:abc', dispatch);
		expect(showChanges).not.toHaveBeenCalled();
	});

	it.each<[string, () => unknown]>([
		['this Ring manages no app', () => enrolled.mockResolvedValue({ apps: [], isComplete: true })],
		['the list does not load', () => load.mockResolvedValue(err('offline'))],
	])('starts no run when %s', async (_, given) => {
		given();
		await loadShownApps('pk:abc', dispatch);
		expect(resumeIfDue).not.toHaveBeenCalled();
	});
});

describe('resumeAllDispatch', () => {
	beforeEach(() => {
		mockPubkys = { first: {}, second: {} };
		jest.mocked(endedDispatchRuns).mockReturnValue(0);
	});

	it('does nothing while the phone is offline, and shows nothing', async () => {
		connected.mockResolvedValueOnce(false);
		await resumeAllDispatch(dispatch);
		expect(connected).toHaveBeenCalledWith({ displayToastIfOnline: false, displayToastIfOffline: false });
		expect(resumeIfDue).not.toHaveBeenCalled();

		await resumeAllDispatch(dispatch);
		expect(resumeIfDue.mock.calls).toEqual([
			['first', getPubkySigningKey, false, 0],
			['second', getPubkySigningKey, false, 0],
		]);
		expect(showResult).not.toHaveBeenCalled();
		expect(requireDeviceAuthentication).not.toHaveBeenCalled();
	});

	it('says first what it could not before Ring was closed, also offline and when no run is due', async () => {
		connected.mockImplementationOnce(async () => {
			expect(jest.mocked(tellEnded).mock.calls).toEqual([['first'], ['second']]);
			return false;
		});
		await resumeAllDispatch(dispatch);
		expect(connected).toHaveBeenCalledTimes(1);
		expect(tellEnded).toHaveBeenCalledTimes(2);
	});

	it('counts a run of any pubky that ends since Ring was opened, before its turn', async () => {
		const ended: Record<string, number> = { first: 3, second: 5 };
		jest.mocked(endedDispatchRuns).mockImplementation(pubky => ended[pubky]);
		// The list that is shown starts runs, too.
		connected.mockImplementationOnce(async () => {
			ended.first += 1;
			return true;
		});
		resumeIfDue.mockImplementationOnce(async () => {
			ended.second += 1;
			return false;
		});
		await resumeAllDispatch(dispatch);
		expect(resumeIfDue.mock.calls).toEqual([
			['first', getPubkySigningKey, false, 3],
			['second', getPubkySigningKey, false, 5],
		]);
	});

	it('shows what each run changed in the list', async () => {
		resumeIfDue.mockResolvedValueOnce(true).mockRejectedValueOnce(new Error('no store'));
		await resumeAllDispatch(dispatch);
		expect(showChanges.mock.calls).toEqual([['first', dispatch]]);

		// None was due.
		await resumeAllDispatch(dispatch);
		expect(showChanges).toHaveBeenCalledTimes(1);
		expect(load).not.toHaveBeenCalled();
	});

	it('tries again to take what a revoked app gave itself, also when no run is due', async () => {
		resumeIfDue.mockResolvedValue(false);
		await resumeAllDispatch(dispatch);
		expect(showChanges).not.toHaveBeenCalled();
		const [pubky] = Object.keys(mockPubkys);
		jest.mocked(settledRevocations).mockImplementation(of => (of === pubky ? [{ clientId: 'shop.example', grantIds: [] }] : []));
		await resumeAllDispatch(dispatch);
		expect(showChanges.mock.calls).toEqual([[pubky, dispatch]]);
		jest.mocked(settledRevocations).mockImplementation(() => []);
	});

	it('goes on to the next pubky meanwhile, also when that fails', async () => {
		resumeIfDue.mockResolvedValue(true);
		showChanges.mockReturnValueOnce(new Promise(() => undefined)).mockRejectedValueOnce(new Error('no store'));
		await resumeAllDispatch(dispatch);
		expect(showChanges.mock.calls.map(([pubky]) => pubky)).toEqual(['first', 'second']);
	});

	it('makes up for a run left out while offline, once', async () => {
		await resumeSkippedDispatch(dispatch);
		expect(resumeIfDue).not.toHaveBeenCalled();

		connected.mockResolvedValueOnce(false);
		await resumeAllDispatch(dispatch);
		expect(resumeIfDue).not.toHaveBeenCalled();
		await resumeSkippedDispatch(dispatch);
		expect(resumeIfDue).toHaveBeenCalledTimes(2);
		await resumeSkippedDispatch(dispatch);
		expect(resumeIfDue).toHaveBeenCalledTimes(2);
	});

	it('makes up for it also when the connection came back while Ring still looked for it', async () => {
		const looking = Promise.withResolvers<boolean>();
		connected.mockReturnValueOnce(looking.promise);
		const started = resumeAllDispatch(dispatch);
		const back = resumeSkippedDispatch(dispatch);
		looking.resolve(false);
		await Promise.all([started, back]);
		expect(resumeIfDue).toHaveBeenCalledTimes(2);
	});

	it('counts a connection that could not be looked up as missing', async () => {
		connected.mockRejectedValueOnce(new Error('no answer'));
		await resumeAllDispatch(dispatch);
		expect(resumeIfDue).not.toHaveBeenCalled();
		await resumeSkippedDispatch(dispatch);
		expect(resumeIfDue).toHaveBeenCalledTimes(2);
	});

	it('takes one pubky after the other, and once more for returns meanwhile', async () => {
		const first = Promise.withResolvers<boolean>();
		resumeIfDue.mockReturnValueOnce(first.promise);
		const all = [resumeAllDispatch(dispatch), resumeAllDispatch(dispatch), resumeAllDispatch(dispatch)];
		await new Promise(resolve => setImmediate(resolve));
		expect(resumeIfDue).toHaveBeenCalledTimes(1);
		first.resolve(true);
		await Promise.all(all);
		// One that failed before the return is tried again. Those that went through aren't due.
		expect(resumeIfDue.mock.calls.map(([pubky]) => pubky)).toEqual(['first', 'second', 'first', 'second']);
	});

	it('goes around once more for a return at any moment until it is over', async () => {
		for (let step = 0; step < 40; step += 1) {
			connected.mockClear();
			const all = [resumeAllDispatch(dispatch)];
			for (let i = 0; i < step; i += 1) await Promise.resolve();
			all.push(resumeAllDispatch(dispatch));
			await Promise.all(all);
			await new Promise(resolve => setImmediate(resolve));
			expect([step, connected.mock.calls.length]).toEqual([step, 2]);
		}
	});

	it('goes on after a failure without showing it', async () => {
		resumeIfDue.mockRejectedValueOnce(new Error('no store'));
		await resumeAllDispatch(dispatch);
		expect(resumeIfDue).toHaveBeenCalledTimes(2);
		connected.mockRejectedValueOnce(new Error('no network state'));
		await resumeAllDispatch(dispatch);
		await resumeAllDispatch(dispatch);
		expect(resumeIfDue).toHaveBeenCalledTimes(4);
		expect(showResult).not.toHaveBeenCalled();
	});
});
