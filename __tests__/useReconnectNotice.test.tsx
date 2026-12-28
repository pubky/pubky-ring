import type { EffectCallback } from 'react';
import { renderHook } from '@testing-library/react-native';
import { AppState, type AppStateStatus } from 'react-native';
import { useReconnectNotice } from '../src/hooks/useReconnectNotice';
import { tellReconnects } from '../src/utils/manageInRing';

let mockFocused = true;
let mockUntold = true;

jest.mock('@react-navigation/native', () => ({
	useFocusEffect: (effect: EffectCallback) => {
		const ReactMock = require('react');
		ReactMock.useEffect(() => effect(), [effect]);
	},
	useNavigation: () => mockNavigation,
}));
const mockNavigation = { isFocused: () => mockFocused };
jest.mock('react-redux', () => ({ useSelector: (select: (state: unknown) => unknown) => select({}) }));
jest.mock('../src/store/selectors/pubkySelectors.ts', () => ({ getAllPubkys: () => ({}) }));
jest.mock('../src/utils/manageInRing.ts', () => ({
	hasUntoldReconnects: () => mockUntold,
	tellReconnects: jest.fn(),
}));

describe('useReconnectNotice', () => {
	const tell = jest.mocked(tellReconnects);
	let enter: (state: AppStateStatus) => void = () => undefined;

	beforeEach(() => {
		jest.clearAllMocks();
		mockFocused = true;
		mockUntold = true;
		AppState.currentState = 'active';
		jest.spyOn(AppState, 'addEventListener').mockImplementation((_, listener) => {
			enter = listener as typeof enter;
			return { remove: () => undefined } as never;
		});
	});
	afterEach(() => {
		jest.restoreAllMocks();
	});

	it('comes when the screen opens', () => {
		renderHook(() => useReconnectNotice());
		expect(tell).toHaveBeenCalledTimes(1);
	});

	it('comes as soon as there is something to say', () => {
		mockUntold = false;
		const { rerender } = renderHook(() => useReconnectNotice());
		expect(tell).not.toHaveBeenCalled();
		mockUntold = true;
		rerender(undefined);
		expect(tell).toHaveBeenCalledTimes(1);
	});

	it('comes when the user returns to Ring', () => {
		renderHook(() => useReconnectNotice());
		enter('background');
		expect(tell).toHaveBeenCalledTimes(1);
		enter('active');
		expect(tell).toHaveBeenCalledTimes(2);
	});

	it('does not come over another screen or sheet', () => {
		mockFocused = false;
		renderHook(() => useReconnectNotice());
		expect(tell).not.toHaveBeenCalled();
	});
});
