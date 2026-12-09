import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import EnablePasskeySheet from '../src/sheets/EnablePasskeySheet';
import { InputAction, type ParsedInput } from '../src/utils/inputParser';
import { hideSheet } from '../src/sheets/sheetNavigation.tsx';
import { routeInputWithContext, showAuthPubkySelection } from '../src/utils/inputHandlerUtils';
import { getAutoAuthFromStore } from '../src/utils/store-helpers';
import { enablePasskeyProvider } from '../src/passkey/native';
import { markPasskeyEnablePromptSeen, waitForReturnFromSettings } from '../src/passkey/enablePrompt';
import enLocale from '../src/i18n/locales/en.json';
import esLocale from '../src/i18n/locales/es.json';

const mockDispatch = jest.fn();

jest.mock('react-redux', () => ({
	useDispatch: () => mockDispatch,
}));

jest.mock('react-i18next', () => ({
	useTranslation: () => ({ t: (key: string) => key }),
}));

jest.mock('../src/components/Sheet.tsx', () => {
	const ReactMock = require('react');
	const { Text, View } = require('react-native');
	return {
		__esModule: true,
		default: ({
			title,
			titleTestID,
			gradientType,
			scrollable,
			children,
		}: {
			title: string;
			titleTestID?: string;
			gradientType?: string;
			scrollable?: boolean;
			children: React.ReactNode;
		}) =>
			ReactMock.createElement(
				View,
				{
					testID: 'MockSheet',
					accessibilityLabel: gradientType,
					accessibilityValue: { text: String(Boolean(scrollable)) },
				},
				ReactMock.createElement(Text, { testID: titleTestID }, title),
				children,
			),
	};
});

jest.mock('../src/components/Button.tsx', () => {
	const ReactMock = require('react');
	const { Pressable, Text } = require('react-native');
	return {
		__esModule: true,
		default: ({ text, variant, size, ...props }: { text: string; variant?: string; size?: string }) =>
			ReactMock.createElement(
				Pressable,
				{ ...props, accessibilityHint: `${variant}:${size}` },
				ReactMock.createElement(Text, null, text),
			),
	};
});

jest.mock('../src/theme/typography.ts', () => {
	const { Text } = require('react-native');
	return { Text5Xl: Text, TextBaseM: Text };
});

jest.mock('../src/sheets/sheetNavigation.tsx', () => ({
	hideSheet: jest.fn(),
	showSheet: jest.fn(),
}));

jest.mock('../src/utils/inputHandlerUtils.ts', () => ({
	routeInputWithContext: jest.fn(() => Promise.resolve()),
	showAuthPubkySelection: jest.fn(),
}));

jest.mock('../src/utils/store-helpers.ts', () => ({
	getAutoAuthFromStore: jest.fn(() => false),
}));

jest.mock('../src/passkey/native.ts', () => ({
	enablePasskeyProvider: jest.fn(async () => ({ enabled: true, openedSettings: false })),
}));

jest.mock('../src/passkey/enablePrompt.ts', () => ({
	markPasskeyEnablePromptSeen: jest.fn(),
	waitForReturnFromSettings: jest.fn(() => Promise.resolve()),
}));

const PUBKY = '8um71us3fyw6h8wbcxb5ar3rwusy1a6u49956ikzojg3gcwd1dty';

const makeParsedAuth = (): ParsedInput => {
	const rawUrl =
		'pubkyauth://signin_grant?caps=/pub/pubky.app/:rw&relay=https://relay.example/inbox&secret=s&pkh=1';
	return {
		action: InputAction.Auth,
		data: {
			action: InputAction.Auth,
			params: {
				kind: 'signin_grant',
				relay: 'https://relay.example/inbox',
				secret: 's',
				caps: ['/pub/pubky.app/:rw'],
			},
			rawUrl,
		},
		source: 'deeplink',
		rawInput: rawUrl,
	};
};

type BeforeRemoveEvent = { data: { action: { type: string } } };

const renderSheet = (options: { pubky?: string } = { pubky: PUBKY }) => {
	const { pubky } = options;
	const parsedInput = makeParsedAuth();
	let beforeRemoveListener: ((event: BeforeRemoveEvent) => void) | undefined;
	const navigation = {
		addListener: jest.fn((event: string, listener: (e: BeforeRemoveEvent) => void) => {
			if (event === 'beforeRemove') beforeRemoveListener = listener;
			return () => {
				if (beforeRemoveListener === listener) beforeRemoveListener = undefined;
			};
		}),
	};

	const utils = render(
		<EnablePasskeySheet
			navigation={navigation as never}
			route={{
				key: 'EnablePasskeySheet',
				name: 'EnablePasskeySheet',
				params: { pendingAuth: { parsedInput, pubky } },
			}}
		/>,
	);

	return {
		...utils,
		parsedInput,
		triggerBeforeRemove: (type: string) => beforeRemoveListener?.({ data: { action: { type } } }),
	};
};

describe('EnablePasskeySheet', () => {
	beforeEach(() => {
		jest.clearAllMocks();
		(getAutoAuthFromStore as jest.Mock).mockReturnValue(false);
		(enablePasskeyProvider as jest.Mock).mockResolvedValue({ enabled: true, openedSettings: false });
		(waitForReturnFromSettings as jest.Mock).mockResolvedValue(undefined);
	});

	it('renders the design copy, padlock artwork, non-scrollable brand sheet, and marks prompt seen on mount', () => {
		renderSheet();

		expect(markPasskeyEnablePromptSeen).toHaveBeenCalledTimes(1);
		expect(screen.getByTestId('MockSheet').props.accessibilityLabel).toBe('brand');
		expect(screen.getByTestId('MockSheet').props.accessibilityValue).toEqual({ text: 'false' });
		expect(screen.getByTestId('EnablePasskeyTitle').props.children).toBe('passkey.prompt.title');
		expect(screen.getByText('passkey.prompt.headline')).toBeTruthy();
		expect(screen.getByText('passkey.prompt.description')).toBeTruthy();
		expect(screen.getByTestId('EnablePasskeyPadlockImage')).toBeTruthy();
		expect(screen.getByTestId('EnablePasskeyCancelButton').props.accessibilityHint).toBe('outline:large');
		expect(screen.getByTestId('EnablePasskeyConfirmButton').props.accessibilityHint).toBe('secondary:large');
	});

	it('breaks the headline explicitly across three lines in both en and es locales', () => {
		expect(enLocale.passkey.prompt.headline).toBe('Enable\nPasskey\nSign-in.');
		expect(esLocale.passkey.prompt.headline.split('\n')).toHaveLength(3);
	});

	it('keeps the padlock at 200x200 on normal screens and scales down on small viewports', () => {
		renderSheet();

		fireEvent(screen.getByTestId('EnablePasskeyImageContainer'), 'layout', {
			nativeEvent: { layout: { width: 327, height: 280 } },
		});
		expect(screen.getByTestId('EnablePasskeyPadlockFrame')).toHaveStyle({ width: 200, height: 200 });
		expect(screen.getByTestId('EnablePasskeyPadlockImage')).toHaveStyle({
			width: 238.08,
			height: 238.08,
		});

		fireEvent(screen.getByTestId('EnablePasskeyImageContainer'), 'layout', {
			nativeEvent: { layout: { width: 327, height: 120 } },
		});
		expect(screen.getByTestId('EnablePasskeyPadlockFrame')).toHaveStyle({ width: 120, height: 120 });
		expect(screen.getByTestId('EnablePasskeyPadlockImage')).toHaveStyle({
			width: 142.85,
			height: 142.85,
		});
	});

	it('continues the pending auth request when Cancel is tapped', async () => {
		const { parsedInput } = renderSheet({ pubky: PUBKY });

		await act(async () => {
			fireEvent.press(screen.getByTestId('EnablePasskeyCancelButton'));
		});

		expect(enablePasskeyProvider).not.toHaveBeenCalled();
		expect(routeInputWithContext).toHaveBeenCalledWith(parsedInput, PUBKY, 'deeplink', mockDispatch);
		expect(hideSheet).toHaveBeenCalledWith('enable-passkey');
	});

	it('opens the pubky selector when multiple pubkys are pending', async () => {
		const { parsedInput } = renderSheet({ pubky: undefined });

		await act(async () => {
			fireEvent.press(screen.getByTestId('EnablePasskeyCancelButton'));
		});

		expect(showAuthPubkySelection).toHaveBeenCalledWith(parsedInput, 'deeplink');
		expect(routeInputWithContext).not.toHaveBeenCalled();
	});

	it('closes immediately before routing when auto-auth is enabled', async () => {
		(getAutoAuthFromStore as jest.Mock).mockReturnValue(true);
		const callOrder: string[] = [];
		(hideSheet as jest.Mock).mockImplementation(() => callOrder.push('hide'));
		(routeInputWithContext as jest.Mock).mockImplementation(async () => {
			callOrder.push('route');
		});

		renderSheet({ pubky: PUBKY });

		await act(async () => {
			fireEvent.press(screen.getByTestId('EnablePasskeyCancelButton'));
		});

		expect(callOrder[0]).toBe('hide');
		expect(callOrder[1]).toBe('route');
	});

	it('runs the shared enable helper and continues pending auth when Enable is tapped (in-app flow)', async () => {
		const { parsedInput } = renderSheet({ pubky: PUBKY });

		await act(async () => {
			fireEvent.press(screen.getByTestId('EnablePasskeyConfirmButton'));
		});

		expect(enablePasskeyProvider).toHaveBeenCalledTimes(1);
		expect(waitForReturnFromSettings).not.toHaveBeenCalled();
		expect(routeInputWithContext).toHaveBeenCalledWith(parsedInput, PUBKY, 'deeplink', mockDispatch);
	});

	it('still resumes pending auth when enablePasskeyProvider rejects', async () => {
		const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
		(enablePasskeyProvider as jest.Mock).mockRejectedValue(new Error('native failure'));
		const { parsedInput } = renderSheet({ pubky: PUBKY });

		await act(async () => {
			fireEvent.press(screen.getByTestId('EnablePasskeyConfirmButton'));
		});

		expect(warnSpy).toHaveBeenCalled();
		expect(routeInputWithContext).toHaveBeenCalledWith(parsedInput, PUBKY, 'deeplink', mockDispatch);
		warnSpy.mockRestore();
	});

	it('waits for return from OS Settings before resuming pending auth when settings were opened', async () => {
		let resolveReturn!: () => void;
		(enablePasskeyProvider as jest.Mock).mockResolvedValue({ enabled: null, openedSettings: true });
		(waitForReturnFromSettings as jest.Mock).mockImplementation(
			() =>
				new Promise<void>(resolve => {
					resolveReturn = resolve;
				}),
		);

		const { parsedInput } = renderSheet({ pubky: PUBKY });

		fireEvent.press(screen.getByTestId('EnablePasskeyConfirmButton'));

		await waitFor(() => expect(waitForReturnFromSettings).toHaveBeenCalledTimes(1));
		expect(routeInputWithContext).not.toHaveBeenCalled();

		await act(async () => {
			resolveReturn();
		});

		expect(routeInputWithContext).toHaveBeenCalledWith(parsedInput, PUBKY, 'deeplink', mockDispatch);
	});

	it('continues pending auth if user dismisses the sheet by swipe or back button', async () => {
		const { parsedInput, triggerBeforeRemove, unmount } = renderSheet({ pubky: PUBKY });

		triggerBeforeRemove('POP');
		unmount();

		await waitFor(() =>
			expect(routeInputWithContext).toHaveBeenCalledWith(parsedInput, PUBKY, 'deeplink', mockDispatch),
		);
	});

	it('does not re-run old pending auth when explicitly replaced by a navigation RESET', async () => {
		const { triggerBeforeRemove, unmount } = renderSheet({ pubky: PUBKY });

		triggerBeforeRemove('RESET');
		unmount();

		await act(async () => {
			await Promise.resolve();
		});
		expect(routeInputWithContext).not.toHaveBeenCalled();
		expect(showAuthPubkySelection).not.toHaveBeenCalled();
	});
});
