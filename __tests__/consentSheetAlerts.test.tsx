import React from 'react';
import type { EffectCallback } from 'react';
import { act, renderAsync, renderHook } from '@testing-library/react-native';
import { Alert, AppState, type AppStateStatus } from 'react-native';
import { get } from '@synonymdev/react-native-pubky';
import { err, ok } from '@synonymdev/result';
import AuthLink from '../src/authLink/AuthLink';
import { authLink } from '../src/authLink/native';
import { useManageInRingQuestion } from '../src/hooks/useManageInRingQuestion';
import { restoreDispatch, showResult } from '../src/utils/dispatch';
import { manageInRing, tellReconnects } from '../src/utils/manageInRing';
import { listBitkitSignerIds } from '../src/utils/sharedPubky';
import { flushStore } from '../src/utils/store-helpers';
import type { ISetPubkyData } from '../src/types/pubky';

let mockPubkys: Record<string, ISetPubkyData> = {};
// Whether the activity in front, which React Native puts alerts on, is a consent sheet.
let mockSheetInFront = false;
let mockDeepLink = '';

jest.mock('immer', () => jest.requireActual('../node_modules/immer/dist/cjs/index.js'));
jest.mock('@react-navigation/native', () => ({
	useFocusEffect: (effect: EffectCallback) => {
		require('react').useEffect(effect, [effect]);
	},
	useNavigation: () => ({ isFocused: () => true }),
}));
jest.mock('react-redux', () => ({
	useDispatch: () => jest.fn(),
	useSelector: (select: (state: unknown) => unknown) => select({ pubky: { pubkys: mockPubkys } }),
}));
jest.mock('react-i18next', () => {
	const t = (key: string): string => key;
	return { useTranslation: () => ({ t }) };
});
jest.mock('@synonymdev/react-native-pubky', () => ({ get: jest.fn() }));
jest.mock('../src/i18n', () => ({ __esModule: true, default: { t: (key: string) => key } }));
jest.mock('../src/screens/ConfirmAuth', () => ({ ConfirmAuthRequest: () => null }));
jest.mock('../src/screens/SelectPubky', () => ({ SelectPubkyContent: () => null }));
jest.mock('../src/components/Sheet', () => ({}));
jest.mock('../src/authLink/native', () => ({
	authLink: { readLink: jest.fn(), complete: jest.fn(), isConsentSheetInFront: () => mockSheetInFront },
	onAuthLinkBack: () => () => undefined,
}));
jest.mock('../src/passkey/enablePrompt', () => ({}));
jest.mock('../src/utils/actions/authAction', () => ({}));
jest.mock('../src/utils/inputParser', () => ({ InputAction: {}, parseInput: jest.fn() }));
jest.mock('../src/sheets/sheetNavigation', () => ({ isSheetOpen: () => false }));
jest.mock('../src/store/selectors/pubkySelectors', () => ({
	getAllPubkys: () => mockPubkys,
	getAuthorizablePubkys: () => mockPubkys,
	getDeepLink: () => mockDeepLink,
}));
jest.mock('../src/store/slices/pubkysSlice', () => ({
	addProcessing: jest.fn(),
	removeProcessing: jest.fn(),
}));
jest.mock('../src/utils/authorizedGrants', () => ({}));
jest.mock('../src/utils/deviceAuth', () => ({
	DeviceAuthError: class extends Error {},
	requireDeviceAuthentication: jest.fn(async () => false),
}));
jest.mock('@synonymdev/react-native-toast', () => ({ showToast: jest.fn() }));
jest.mock('../src/utils/dispatch', () => ({
	noteStopped: jest.fn(),
	restoreDispatch: jest.fn(),
	// As they are, so that one message waits for the one before.
	showResult: jest.fn(jest.requireActual('../src/utils/dispatch').showResult),
	whenFree: jest.requireActual('../src/utils/dispatch').whenFree,
	signerNow: jest.fn(async () => undefined),
	toastTime: () => ({}),
	untoldReconnects: ({ dispatchReconnect = [], dispatchReconnectUntold }: ISetPubkyData) =>
		dispatchReconnectUntold ? dispatchReconnect : [],
}));
jest.mock('../src/utils/helpers', () => ({}));
jest.mock('../src/utils/pubky', () => ({
	getPubkySigningKey: jest.fn(async () => require('@synonymdev/result').ok('secret')),
	truncatePubky: (pubky: string) => pubky,
}));
jest.mock('../src/utils/sharedPubky', () => ({ listBitkitSignerIds: jest.fn() }));
jest.mock('../src/utils/store-helpers', () => ({
	flushStore: jest.fn(async () => undefined),
	getAllPubkysFromStore: () => mockPubkys,
	getPubkyDataFromStore: (pubky: string) => mockPubkys[pubky],
	getStore: () => ({}),
	setPubkyDataInStore: (pubky: string, data: ISetPubkyData) => {
		mockPubkys = { ...mockPubkys, [pubky]: { ...mockPubkys[pubky], ...data } };
	},
}));

const SIGNER = 'ab'.repeat(16);
const base64Url = (value: string | Buffer): string => Buffer.from(value).toString('base64url');
const record = JSON.stringify({
	body: base64Url(JSON.stringify({ signer: base64Url(Buffer.from(SIGNER, 'hex')), apps: [] })),
});

describe('alerts of Ring beside a consent sheet', () => {
	const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
	const listeners = new Set<(state: AppStateStatus) => void>();
	jest.spyOn(AppState, 'addEventListener').mockImplementation((_, listener) => {
		const notify = listener as (state: AppStateStatus) => void;
		listeners.add(notify);
		return { remove: () => listeners.delete(notify) } as unknown as ReturnType<
			typeof AppState.addEventListener
		>;
	});
	const change = async (state: AppStateStatus): Promise<void> => {
		await act(async () => {
			AppState.currentState = state;
			listeners.forEach(listener => listener(state));
		});
	};
	/** An activity comes to the front: React Native makes it the current one before it says "active". */
	const bringToFront = async (activity: 'Ring' | 'sheet'): Promise<void> => {
		await change('background');
		mockSheetInFront = activity === 'sheet';
		await change('active');
	};
	const openLink = async (): Promise<void> => {
		jest.mocked(authLink.readLink).mockReturnValue(Promise.withResolvers<string>().promise);
		await renderAsync(<AuthLink requestId="one" />);
		expect(authLink.readLink).toHaveBeenCalledWith('one');
	};
	const disconnectQuestion = async (): Promise<void> => {
		jest.mocked(restoreDispatch).mockResolvedValue(ok({ lost: ['Shop'], survey: 'one' }));
		// Not awaited: an alert waits for its answer.
		await act(async () => {
			manageInRing('pk:abc', jest.fn());
		});
	};

	beforeEach(() => {
		jest.clearAllMocks();
		listeners.clear();
		mockPubkys = { 'pk:abc': { name: 'Anna' } };
		mockSheetInFront = false;
		mockDeepLink = '';
		jest.useFakeTimers();
		AppState.currentState = 'background';
		jest.mocked(listBitkitSignerIds).mockResolvedValue([SIGNER]);
		jest.mocked(get).mockResolvedValue(ok(record));
	});

	// Answers what is still open, as Ring shows one alert at a time, and lets a message have its time.
	afterEach(async () => {
		await act(async () => {
			alert.mock.lastCall?.[2]?.[0]?.onPress?.();
			jest.runAllTimers();
		});
		jest.useRealTimers();
	});
	const fail = async (pubky: string, reason: string): Promise<void> => {
		jest.mocked(restoreDispatch).mockResolvedValueOnce(err(reason));
		await act(async () => manageInRing(pubky, jest.fn()));
	};
	const said = (): string[] =>
		jest.mocked(showResult).mock.calls.map(([{ title, description }]) => `${title}: ${description}`);

	it('asks about Bitkit only once the link sheet is gone', async () => {
		// Home stays mounted in the background.
		renderHook(() => useManageInRingQuestion());
		await act(async () => undefined);

		// The sheet's activity resumes the React host it shares with Home, and reads its link.
		await bringToFront('sheet');
		await openLink();
		await bringToFront('sheet');
		expect(alert).not.toHaveBeenCalled();
		expect(mockPubkys['pk:abc'].manageInRingAsked).toBeUndefined();

		await bringToFront('Ring');
		expect(alert).toHaveBeenCalledTimes(1);
		expect(alert).toHaveBeenCalledWith(
			'Anna',
			'manageInRing.question',
			expect.any(Array),
			expect.any(Object),
		);
	});

	it('does not take the question as asked when a sheet comes up while it is saved', async () => {
		AppState.currentState = 'active';
		jest.mocked(flushStore).mockImplementationOnce(async () => {
			mockSheetInFront = true;
		});
		renderHook(() => useManageInRingQuestion());
		await act(async () => undefined);
		expect(alert).not.toHaveBeenCalled();
		expect(mockPubkys['pk:abc'].manageInRingAsked).toBe(false);

		await bringToFront('Ring');
		expect(alert).toHaveBeenCalledTimes(1);
	});

	it('tells of apps to reconnect only once the sheet is gone, also before the sheet has rendered', async () => {
		mockPubkys = { 'pk:abc': { dispatchReconnect: ['Shop'], dispatchReconnectUntold: true } };
		renderHook(() => useManageInRingQuestion());
		await act(async () => undefined);
		await bringToFront('sheet');
		expect(alert).not.toHaveBeenCalled();
		expect(tellReconnects()).toBe(false);

		await bringToFront('Ring');
		expect(alert).toHaveBeenCalledWith(
			'manageInRing.reconnectTitle',
			'manageInRing.reconnect',
			expect.any(Array),
			expect.any(Object),
		);
	});

	it('does not ask about disconnecting apps over a sheet', async () => {
		AppState.currentState = 'active';
		mockSheetInFront = true;
		await disconnectQuestion();
		expect(alert).not.toHaveBeenCalled();
		// Nor a toast, which Android would draw on the sheet.
		expect(showResult).not.toHaveBeenCalled();
		await bringToFront('sheet');
		expect(showResult).not.toHaveBeenCalled();

		await bringToFront('Ring');
		await bringToFront('Ring');
		expect(showResult).toHaveBeenCalledTimes(1);
		expect(showResult).toHaveBeenCalledWith(
			expect.objectContaining({ title: 'Anna', description: 'manageInRing.failed' }),
		);
	});

	it('shows why managing failed at once while Ring itself is in front', async () => {
		AppState.currentState = 'active';
		await fail('pk:abc', 'nope');
		expect(said()).toEqual(['common.error: nope']);
	});

	it('names the pubky in it beside a request that is open in Ring', async () => {
		AppState.currentState = 'active';
		mockDeepLink = 'pubkyauth://';
		await fail('pk:abc', 'nope');
		expect(said()).toEqual(['Anna: nope']);
	});

	it('says what waited one after the other, and only the newest about a pubky', async () => {
		mockPubkys = { 'pk:abc': { name: 'Anna' }, 'pk:def': { name: 'Bob' } };
		AppState.currentState = 'active';
		mockSheetInFront = true;
		await fail('pk:abc', 'first');
		await fail('pk:def', 'other');
		await fail('pk:abc', 'second');

		await bringToFront('Ring');
		expect(said()).toEqual(['Bob: other']);
		await act(async () => jest.runOnlyPendingTimers());
		expect(said()).toEqual(['Bob: other', 'Anna: second']);
		await act(async () => jest.runOnlyPendingTimers());
		await bringToFront('Ring');
		expect(said()).toHaveLength(2);
	});

	it('keeps what waited when Ring is left before its turn', async () => {
		mockPubkys = { 'pk:abc': { name: 'Anna' }, 'pk:def': { name: 'Bob' } };
		AppState.currentState = 'active';
		mockSheetInFront = true;
		await fail('pk:abc', 'first');
		await fail('pk:def', 'other');

		await bringToFront('Ring');
		await change('background');
		await act(async () => jest.runOnlyPendingTimers());
		expect(said()).toEqual(['Anna: first']);
		await change('active');
		expect(said()).toEqual(['Anna: first', 'Bob: other']);
	});

	it('is not held back by a sheet left in the background', async () => {
		AppState.currentState = 'active';
		mockSheetInFront = true;
		await openLink();
		// Home, then Ring: the sheet stays mounted on its own task.
		await bringToFront('Ring');
		await disconnectQuestion();
		expect(alert).toHaveBeenCalledWith(
			'Anna',
			'manageInRing.losesApps',
			expect.any(Array),
			expect.any(Object),
		);
		expect(showResult).not.toHaveBeenCalled();
	});
});
