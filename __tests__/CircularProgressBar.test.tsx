import React from 'react';
import { render } from '@testing-library/react-native';
import { Circle } from 'react-native-svg';
import CircularProgressBar from '../src/components/CircularProgressBar';

const MOCK_MUTED_FOREGROUND = '#89898F';

jest.mock('styled-components/native', () => ({
	useTheme: () => ({ colors: { mutedForeground: MOCK_MUTED_FOREGROUND } }),
}));

jest.mock('react-native-svg', () => {
	const ReactMock = require('react');
	const { View } = require('react-native');
	return {
		__esModule: true,
		default: ({ children, ...props }: { children?: React.ReactNode }) =>
			ReactMock.createElement(View, props, children),
		Circle: (props: Record<string, unknown>) => ReactMock.createElement(View, props),
	};
});

jest.mock('react-native-reanimated', () => ({
	__esModule: true,
	default: { createAnimatedComponent: (component: unknown) => component },
	Easing: { linear: jest.fn() },
	cancelAnimation: jest.fn(),
	useAnimatedProps: () => ({}),
	useSharedValue: (initialValue: number) => ({ value: initialValue }),
	withTiming: (value: number) => value,
}));

describe('CircularProgressBar', () => {
	it('defaults the progress ring stroke to theme.colors.mutedForeground', () => {
		const { UNSAFE_getAllByType } = render(<CircularProgressBar duration={60000} size={24} drain />);
		const circles = UNSAFE_getAllByType(Circle);
		expect(circles).toHaveLength(2);
		expect(circles[1].props.stroke).toBe(MOCK_MUTED_FOREGROUND);
	});

	it('respects an explicit filledColor override', () => {
		const { UNSAFE_getAllByType } = render(
			<CircularProgressBar duration={60000} size={24} filledColor="#C8FF00" drain />,
		);
		const circles = UNSAFE_getAllByType(Circle);
		expect(circles[1].props.stroke).toBe('#C8FF00');
	});
});
