import React, { type ReactElement } from 'react';
import type { EffectCallback } from 'react';
import { act, renderAsync, renderHook, type RenderResult } from '@testing-library/react-native';
import { Alert, AppState, type AppStateStatus } from 'react-native';
import { get } from '@synonymdev/react-native-pubky';
import { ok } from '@synonymdev/result';
import { AuthLinkRoot, PasskeyConsentRoot } from '../src/ConsentRoots';
import { authLink } from '../src/authLink/native';
import { useManageInRingQuestion } from '../src/hooks/useManageInRingQuestion';
import type { PasskeyRequestProps } from '../src/passkey/request';
import { restoreDispatch, showResult } from '../src/utils/dispatch';
import { manageInRing, tellReconnects } from '../src/utils/manageInRing';
import { listBitkitSignerIds } from '../src/utils/sharedPubky';
import type { ISetPubkyData } from '../src/types/pubky';

let mockPubkys: Record<string, ISetPubkyData> = {};
let mockOpenHome: () => void = () => undefined;

jest.mock('immer', () => jest.requireActual('../node_modules/immer/dist/cjs/index.js'));
jest.mock('@react-navigation/native', () => ({
	useFocusEffect: (effect: EffectCallback) => {
		mockOpenHome = effect;
		require('react').useEffect(effect, [effect]);
	},
	useNavigation: () => ({ isFocused: () => true }),
}));
jest.mock('react-redux', () => ({
	Provider: ({ children }: { children: ReactElement }) => children,
	useDispatch: () => jest.fn(),
	useSelector: (select: (state: unknown) => unknown) => select({ pubky: { pubkys: mockPubkys } }),
}));
jest.mock('redux-persist/integration/react', () => ({
	PersistGate: ({ children }: { children: ReactElement }) => children,
}));
jest.mock('react-native-safe-area-context', () => ({
	SafeAreaProvider: ({ children }: { children: ReactElement }) => children,
}));
jest.mock('react-i18next', () => {
	const t = (key: string): string => key;
	return { useTranslation: () => ({ t }) };
});
jest.mock('@synonymdev/react-native-pubky', () => ({ get: jest.fn() }));
jest.mock('../src/i18n', () => ({ __esModule: true, default: { t: (key: string) => key } }));
jest.mock('../src/store', () => ({ store: {}, persistor: {} }));
jest.mock('../src/theme', () => ({ darkTheme: {} }));
jest.mock('../src/theme/toast', () => ({}));
jest.mock('../src/screens/PasskeyConsent.tsx', () => ({ __esModule: true, default: () => null }));
jest.mock('../src/screens/ConfirmAuth', () => ({ ConfirmAuthRequest: () => null }));
jest.mock('../src/screens/SelectPubky', () => ({ SelectPubkyContent: () => null }));
jest.mock('../src/components/Sheet', () => ({}));
jest.mock('../src/authLink/native', () => ({
	authLink: { readLink: jest.fn(), complete: jest.fn() },
	onAuthLinkBack: () => () => undefined,
}));
jest.mock('../src/passkey/enablePrompt', () => ({}));
jest.mock('../src/utils/actions/authAction', () => ({}));
jest.mock('../src/utils/inputParser', () => ({ InputAction: {}, parseInput: jest.fn() }));
jest.mock('../src/sheets/sheetNavigation', () => ({ isSheetOpen: () => false }));
jest.mock('../src/store/selectors/pubkySelectors', () => ({
	getAllPubkys: () => mockPubkys,
	getAuthorizablePubkys: () => mockPubkys,
	getDeepLink: () => '',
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
jest.mock('../src/utils/dispatch', () => ({
	noteStopped: jest.fn(),
	restoreDispatch: jest.fn(),
	showResult: jest.fn(),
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

	// The sheets stay mounted while Ring is in the background: only Android takes them down.
	const openLinkSheet = async (): Promise<RenderResult> => {
		jest.mocked(authLink.readLink).mockReturnValue(Promise.withResolvers<string>().promise);
		return renderAsync(<AuthLinkRoot requestId="one" />) as unknown as Promise<RenderResult>;
	};

	beforeEach(() => {
		jest.clearAllMocks();
		listeners.clear();
		mockPubkys = { 'pk:abc': { name: 'Anna' } };
		AppState.currentState = 'background';
		jest.mocked(listBitkitSignerIds).mockResolvedValue([SIGNER]);
		jest.mocked(get).mockResolvedValue(ok(record));
	});

	// Answers what is still open, as Ring shows one alert at a time.
	afterEach(() => act(() => alert.mock.lastCall?.[2]?.[0]?.onPress?.()));

	it('asks about Bitkit only once the link sheet is closed', async () => {
		// Home stays mounted in the background.
		renderHook(() => useManageInRingQuestion());
		await act(async () => undefined);
		const sheet = await openLinkSheet();
		expect(authLink.readLink).toHaveBeenCalledWith('one');

		// The sheet's activity resumes the React host it shares with Home.
		await change('active');
		await change('background');
		await change('active');
		expect(alert).not.toHaveBeenCalled();
		expect(mockPubkys['pk:abc'].manageInRingAsked).toBeUndefined();

		await sheet.unmountAsync();
		await change('background');
		await change('active');
		expect(alert).toHaveBeenCalledTimes(1);
		expect(alert).toHaveBeenCalledWith(
			'Anna',
			'manageInRing.question',
			expect.any(Array),
			expect.any(Object),
		);
	});

	it('asks only once the passkey sheet is closed', async () => {
		AppState.currentState = 'active';
		const sheet = (await renderAsync(
			<PasskeyConsentRoot {...({} as PasskeyRequestProps)} />,
		)) as unknown as RenderResult;
		renderHook(() => useManageInRingQuestion());
		await act(async () => undefined);
		expect(alert).not.toHaveBeenCalled();
		await sheet.unmountAsync();
		await act(async () => mockOpenHome());
		expect(alert).toHaveBeenCalledTimes(1);
	});

	it('tells of apps to reconnect only once the link sheet is closed', async () => {
		mockPubkys = { 'pk:abc': { dispatchReconnect: ['Shop'], dispatchReconnectUntold: true } };
		AppState.currentState = 'active';
		const sheet = await openLinkSheet();
		expect(tellReconnects()).toBe(false);
		expect(alert).not.toHaveBeenCalled();
		await sheet.unmountAsync();
		expect(tellReconnects()).toBe(true);
	});

	it('does not ask about disconnecting apps over the link sheet', async () => {
		AppState.currentState = 'active';
		jest.mocked(restoreDispatch).mockResolvedValue(ok({ lost: ['Shop'], survey: 'one' }));
		await openLinkSheet();
		// Not awaited: an alert would wait for its answer.
		await act(async () => {
			manageInRing('pk:abc', jest.fn());
		});
		expect(alert).not.toHaveBeenCalled();
		expect(showResult).toHaveBeenCalledWith(expect.objectContaining({ description: 'manageInRing.failed' }));
	});
});
