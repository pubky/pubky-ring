import type { EffectCallback } from 'react';
import { act, renderHook } from '@testing-library/react-native';
import { Alert, AppState, type AppStateStatus } from 'react-native';
import en from '../src/i18n/locales/en.json';
import es from '../src/i18n/locales/es.json';
import { useManageInRingQuestion } from '../src/hooks/useManageInRingQuestion';
import { findPubkyToAskAbout, manageInRing } from '../src/utils/manageInRing';
import { flushStore, setPubkyDataInStore } from '../src/utils/store-helpers';

let mockFocused = true;
let mockDeepLink = '';
let mockPubky: { name: string } | undefined;
let mockOpen: () => void = () => undefined;

jest.mock('@react-navigation/native', () => ({
	useFocusEffect: (effect: EffectCallback) => {
		const ReactMock = require('react');
		mockOpen = effect;
		ReactMock.useEffect(() => effect(), [effect]);
	},
	useNavigation: () => ({ isFocused: () => mockFocused }),
}));
jest.mock('react-redux', () => ({ useDispatch: () => 'dispatch' }));
jest.mock('react-i18next', () => {
	const t = (key: string): string => key;
	return { useTranslation: () => ({ t }) };
});
jest.mock('../src/store/selectors/pubkySelectors.ts', () => ({ getDeepLink: () => mockDeepLink }));
jest.mock('../src/utils/manageInRing.ts', () => ({
	findPubkyToAskAbout: jest.fn(),
	manageInRing: jest.fn(),
}));
jest.mock('../src/utils/store-helpers.ts', () => ({
	getPubkyDataFromStore: () => mockPubky,
	getStore: () => ({}),
	setPubkyDataInStore: jest.fn(),
	flushStore: jest.fn(),
}));

const find = jest.mocked(findPubkyToAskAbout);

describe('useManageInRingQuestion', () => {
	const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
	const open = async (): Promise<void> => {
		await act(async () => {
			mockOpen();
		});
	};
	const tap = (key: string): void =>
		alert.mock.lastCall?.[2]?.find(button => button.text === key)?.onPress?.();

	beforeEach(() => {
		jest.clearAllMocks();
		mockFocused = true;
		mockDeepLink = '';
		mockPubky = { name: 'Anna' };
		AppState.currentState = 'active';
		find.mockResolvedValue('pk:abc');
		jest.mocked(flushStore).mockResolvedValue(undefined);
	});

	it('is saved as asked before it is shown', async () => {
		const saved = Promise.withResolvers<void>();
		jest.mocked(flushStore).mockReturnValue(saved.promise);
		renderHook(() => useManageInRingQuestion());
		await open();
		expect(setPubkyDataInStore).toHaveBeenCalledWith('pk:abc', { manageInRingAsked: true });
		expect(alert).not.toHaveBeenCalled();
		await act(async () => saved.resolve());
		expect(alert).toHaveBeenCalledTimes(1);
	});

	it('is left out for a pubky deleted while it is saved', async () => {
		jest.mocked(flushStore).mockImplementationOnce(async () => {
			mockPubky = undefined;
		});
		renderHook(() => useManageInRingQuestion());
		await open();
		expect(alert).not.toHaveBeenCalled();
		expect(setPubkyDataInStore).toHaveBeenCalledTimes(1);
		// The next pubky is asked about.
		mockPubky = { name: 'Bob' };
		await open();
		expect(alert).toHaveBeenCalledTimes(1);
	});

	it('stays open when an app sends a request while it is saved', async () => {
		jest.mocked(flushStore).mockImplementationOnce(async () => {
			mockDeepLink = 'pubkyauth://';
		});
		renderHook(() => useManageInRingQuestion());
		await open();
		expect(alert).not.toHaveBeenCalled();
		expect(setPubkyDataInStore).toHaveBeenLastCalledWith('pk:abc', { manageInRingAsked: false });
		mockDeepLink = '';
		await open();
		expect(alert).toHaveBeenCalledTimes(1);
	});

	it('asks one question at a time, and takes "Not now" as the answer for good', async () => {
		renderHook(() => useManageInRingQuestion());
		await open();
		await open();
		expect(find).toHaveBeenCalledTimes(1);
		expect(alert).toHaveBeenCalledTimes(1);
		expect(alert).toHaveBeenCalledWith('Anna', 'manageInRing.question', expect.any(Array), expect.any(Object));
		// Counts from now on, should Ring be closed instead of an answer.
		expect(jest.mocked(setPubkyDataInStore).mock.calls).toEqual([['pk:abc', { manageInRingAsked: true }]]);

		tap('manageInRing.later');
		expect(manageInRing).not.toHaveBeenCalled();
		find.mockResolvedValue(undefined);
		await open();
		expect(find).toHaveBeenCalledTimes(2);
		expect(alert).toHaveBeenCalledTimes(1);
	});

	it('has the usual placeholder for a pubky without a name', async () => {
		mockPubky = { name: '' };
		renderHook(() => useManageInRingQuestion());
		await open();
		expect(alert.mock.lastCall?.[0]).toBe('pubky');
	});

	it('goes on with the next pubky when another alert took its place', async () => {
		renderHook(() => useManageInRingQuestion());
		await open();
		// Android dismisses it without an answer.
		act(() => alert.mock.lastCall?.[3]?.onDismiss?.());
		find.mockResolvedValue('pk:next');
		await open();
		expect(alert).toHaveBeenCalledTimes(2);
		expect(setPubkyDataInStore).toHaveBeenLastCalledWith('pk:next', { manageInRingAsked: true });
	});

	it('manages the pubky in Ring only after the tap', async () => {
		renderHook(() => useManageInRingQuestion());
		await open();
		expect(manageInRing).not.toHaveBeenCalled();
		tap('manageInRing.confirm');
		expect(manageInRing).toHaveBeenCalledWith('pk:abc', 'dispatch');
	});

	it.each<[string, { focused?: boolean; deepLink?: string; appState?: AppStateStatus }]>([
		['another screen or sheet is open', { focused: false }],
		['an app sent a request', { deepLink: 'pubkyauth://' }],
		['Ring went to the background', { appState: 'background' }],
	])('waits for the next time when %s', async (_, { focused = true, deepLink = '', appState = 'active' }) => {
		mockFocused = focused;
		mockDeepLink = deepLink;
		AppState.currentState = appState;
		renderHook(() => useManageInRingQuestion());
		await open();
		expect(alert).not.toHaveBeenCalled();
		expect(setPubkyDataInStore).not.toHaveBeenCalled();

		mockFocused = true;
		mockDeepLink = '';
		AppState.currentState = 'active';
		await open();
		expect(alert).toHaveBeenCalledTimes(1);
	});

	it('uses the approved text, and names the button as the other texts do', () => {
		expect(en.manageInRing.question).toBe(
			'Bitkit manages this pubky. Do you want to manage it in Ring instead?',
		);
		expect([en.manageInRing.confirm, en.manageInRing.later]).toEqual(['Manage in Ring', 'Not now']);
		expect(en.auth.dispatchRefused['other-signer']).toContain(`“${en.manageInRing.action}”`);
		expect(es.auth.dispatchRefused['other-signer']).toContain(`«${es.manageInRing.action}»`);
		expect(en.grants.revokeElsewhere).toContain(`“${en.manageInRing.action}”`);
		expect(es.grants.revokeElsewhere).toContain(`«${es.manageInRing.action}»`);
	});

	it('uses the approved texts for an account that the Dispatch lost', () => {
		expect(en.manageInRing.setUpAgain).toBe('Set up again');
		expect(en.manageInRing.lost).toBe(
			'The server for this pubky’s apps lost data. Set it up again to keep using them. Your connected apps stay connected.',
		);
		expect(en.auth.dispatchRefused['account-lost']).toBe(
			'The server for this pubky’s apps lost data. Open the pubky and tap “Set up again”, then try again.',
		);
		expect(es.auth.dispatchRefused['account-lost']).toContain(`«${es.manageInRing.setUpAgain}»`);
	});
});
