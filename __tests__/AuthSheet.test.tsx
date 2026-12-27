import React from 'react';
import { render } from '@testing-library/react-native';
import AuthSheet from '../src/sheets/AuthSheet';

type ConfirmAuthOptions = (props: { route: object }) => { gestureEnabled: boolean };
let mockConfirmAuthOptions: ConfirmAuthOptions;

jest.mock('@react-navigation/native-stack', () => ({
	createNativeStackNavigator: () => ({
		Navigator: ({ children }: { children: unknown }) => children,
		Screen: ({ name, options }: { name: string; options: ConfirmAuthOptions }) => {
			if (name === 'ConfirmAuth') mockConfirmAuthOptions = options;
			return null;
		},
	}),
}));
jest.mock('../src/components/Sheet.tsx', () => ({ SheetFrame: ({ children }: { children: unknown }) => children }));
jest.mock('../src/utils/dispatch.ts', () => ({
	isDispatchEnrollmentUrl: (url: string) => url.includes('x-pubky-dispatch-request='),
}));
jest.mock('../src/screens/AuthScanner.tsx', () => ({ __esModule: true, default: () => null }));
jest.mock('../src/screens/SelectPubky.tsx', () => ({ __esModule: true, default: () => null }));
jest.mock('../src/screens/ConfirmAuth.tsx', () => ({ __esModule: true, default: () => null }));

const signIn = 'pubkyauth://signin_grant?cid=to.bitkit&secret=s';

it.each([
	{ request: 'a sign-in', kind: 'signin_grant', authUrl: signIn, gestureEnabled: true },
	{ request: 'a parent grant', kind: 'parent_grant', authUrl: 'pubkyauth://parent_grant?s=s', gestureEnabled: false },
	{
		request: 'a request for an app enrollment',
		kind: 'signin_grant',
		authUrl: `${signIn}&x-pubky-dispatch-claim=pubky-dispatch.v1.approval&x-pubky-dispatch-request=e30`,
		gestureEnabled: false,
	},
])('lets the user swipe back from $request to the picker: $gestureEnabled', ({ kind, authUrl, gestureEnabled }) => {
	render(<AuthSheet />);
	const route = { params: { pubky: 'test-pubky', authUrl, authDetails: { kind } } };
	expect(mockConfirmAuthOptions({ route })).toEqual({ gestureEnabled });
});
