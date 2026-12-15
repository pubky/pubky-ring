import React from 'react';
import { Platform, ScrollView, StyleProp, StyleSheet, Text, ViewStyle } from 'react-native';
import { fireEvent, render, screen } from '@testing-library/react-native';
import { SheetFrame, SheetScreen } from '../src/components/Sheet';

let mockRouteName = 'AuthSheet';

jest.mock('@react-navigation/native', () => ({
	useRoute: () => ({ name: mockRouteName }),
	useNavigation: () => ({ goBack: jest.fn() }),
	useIsFocused: () => true,
	useNavigationState: (selector: (state: unknown) => unknown) =>
		selector({ routeNames: ['ConfirmAuth'], index: 0 }),
}));
jest.mock('react-native-reanimated', () => ({
	__esModule: true,
	default: { View: require('react-native').View },
	useSharedValue: (initialValue: unknown) => ({ get: () => initialValue, set: jest.fn() }),
	useAnimatedStyle: () => ({}),
	withSpring: (value: number) => value,
	withTiming: (value: number) => value,
}));
jest.mock('react-native-worklets', () => ({ scheduleOnRN: (callback: () => void) => callback() }));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
jest.mock('../src/sheets/sheetNavigation.tsx', () => ({ hideActiveSheet: jest.fn() }));
jest.mock('../src/components/AppHeader.tsx', () => ({ HEADER_HEIGHT: 56 }));
jest.mock('../src/components/SafeAreaInset.tsx', () => ({ __esModule: true, default: () => null }));
jest.mock('../src/components/LinearGradient.tsx', () => ({
	LinearGradient: require('react-native').View,
	RadialGradient: require('react-native').View,
}));
jest.mock('../src/theme/typography.ts', () => ({ TextLgSb: require('react-native').Text }));
jest.mock('../src/theme/components.ts', () => ({ ThemedView: require('react-native').View }));
jest.mock('../src/icons/index.ts', () => ({ ArrowLeft: () => null }));

afterEach(() => jest.restoreAllMocks());

it('uses the fallback only for revocation on Android 35', () => {
	jest.replaceProperty(Platform, 'OS', 'android');
	jest.spyOn(Platform, 'Version', 'get').mockReturnValue(35);
	mockRouteName = 'RevokeGrantSheet';
	const { rerender } = render(<SheetFrame>{null}</SheetFrame>);
	expect(screen.getByTestId('SheetBackdrop')).toBeVisible();

	mockRouteName = 'AuthSheet';
	rerender(<SheetFrame>{null}</SheetFrame>);
	expect(screen.queryByTestId('SheetBackdrop')).toBeNull();
});

it('runs the sheet back action only after a completed press', () => {
	const onBackPress = jest.fn();
	render(
		<SheetScreen id="auth" title="Authorize" onBackPress={onBackPress}>
			{null}
		</SheetScreen>,
	);
	const backButton = screen.getByTestId('auth-back-button');

	fireEvent(backButton, 'pressIn');
	expect(onBackPress).not.toHaveBeenCalled();
	fireEvent(backButton, 'pressOut');
	expect(onBackPress).not.toHaveBeenCalled();

	fireEvent.press(backButton);
	expect(onBackPress).toHaveBeenCalledTimes(1);
});

it('keeps the handle and title outside the ScrollView and isolates ScrollView in a non-collapsible container', () => {
	render(
		<SheetScreen id="add-pubky" title="Import Pubky" scrollable onBackPress={jest.fn()}>
			<Text testID="sheet-body">Recovery words</Text>
		</SheetScreen>,
	);

	const scrollView = screen.UNSAFE_getByType(ScrollView);
	const title = screen.getByTestId('add-pubky-title');
	const backButton = screen.getByTestId('add-pubky-back-button');
	const body = screen.getByTestId('sheet-body');

	const isDescendantOf = (node: typeof title, ancestor: typeof scrollView): boolean => {
		let current = node.parent;
		while (current) {
			if (current === ancestor) {
				return true;
			}
			current = current.parent;
		}
		return false;
	};

	expect(isDescendantOf(title, scrollView)).toBe(false);
	expect(isDescendantOf(backButton, scrollView)).toBe(false);
	expect(isDescendantOf(body, scrollView)).toBe(true);

	const scrollContainer = scrollView.parent;
	expect(scrollContainer?.props.collapsable).toBe(false);
	expect(StyleSheet.flatten(scrollContainer?.props.style)).toMatchObject({
		flex: 1,
		overflow: 'hidden',
	});

	expect(scrollView.props.keyboardShouldPersistTaps).toBe('handled');
	expect(scrollView.props.automaticallyAdjustKeyboardInsets).toBe(true);
});

it('renders identical header chrome for scrollable and non-scrollable sheets', () => {
	const { toJSON: toScrollableJSON } = render(
		<SheetScreen id="edit-pubky" title="Edit Pubky" scrollable>
			<Text>Body</Text>
		</SheetScreen>,
	);
	const { toJSON: toStaticJSON } = render(
		<SheetScreen id="edit-pubky" title="Edit Pubky">
			<Text>Body</Text>
		</SheetScreen>,
	);

	const scrollableTree = toScrollableJSON() as {
		children: Array<{ type: string; props: { style?: StyleProp<ViewStyle> } }>;
	};
	const staticTree = toStaticJSON() as {
		children: Array<{ type: string; props: { style?: StyleProp<ViewStyle> } }>;
	};

	// First two children of LinearGradient are the drag handle and title header.
	expect(scrollableTree.children[0]).toEqual(staticTree.children[0]);
	expect(JSON.stringify(scrollableTree.children[1])).toBe(JSON.stringify(staticTree.children[1]));
});
