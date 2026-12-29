import React from 'react';
import { BackHandler } from 'react-native';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react-native';
import { GestureHandlerRootView, State } from 'react-native-gesture-handler';
import { fireGestureHandler, getByGestureTestId } from 'react-native-gesture-handler/jest-utils';
import { err, ok } from '@synonymdev/result';
import PasskeyConsent from '../src/screens/PasskeyConsent';
import { approvePasskeyRequest, preparePasskeyRequest } from '../src/passkey/request';
import { refusePasskeyRequest } from '../src/passkey/report';
import { cancelPasskeyRequest } from '../src/passkey/native';
import { getAutoAuthFromStore } from '../src/utils/store-helpers';
import { DeviceAuthError } from '../src/utils/deviceAuth';
import { isManagedHere } from '../src/utils/dispatch';
import type { AuthCapability } from '../src/utils/authCapabilities';

const mockDispatch = jest.fn();
let mockAlwaysShowDetails = false;

jest.mock('immer', () => jest.requireActual('../node_modules/immer/dist/cjs/index.js'));
jest.mock('../src/passkey/request', () => ({
	preparePasskeyRequest: jest.fn(),
	approvePasskeyRequest: jest.fn(),
	PasskeyRequestRejection: class MockPasskeyRequestRejection extends Error {
		code: string;
		constructor(reason: string) {
			super(reason);
			this.code = reason;
		}
	},
}));
jest.mock('../src/passkey/report', () => ({ refusePasskeyRequest: jest.fn(async () => true) }));
jest.mock('../src/passkey/native', () => ({ cancelPasskeyRequest: jest.fn(async () => true) }));
// The one pubky that Ring manages, if any.
let mockManagedPubky: string | undefined;
jest.mock('../src/utils/dispatch.ts', () => ({
	isManagedHere: jest.fn(async (pubky: string) => pubky === mockManagedPubky),
}));
jest.mock('../src/utils/store-helpers.ts', () => ({ getAutoAuthFromStore: jest.fn(() => false) }));
jest.mock('../src/utils/deviceAuth', () => ({
	DeviceAuthError: class MockDeviceAuthError extends Error {
		code: string;
		constructor(errorCode: string) {
			super(errorCode);
			this.code = errorCode;
		}
	},
}));
jest.mock('react-redux', () => ({
	useDispatch: () => mockDispatch,
	useSelector: (selector: (state: unknown) => unknown) =>
		selector({ settings: { alwaysShowAuthDetails: mockAlwaysShowDetails } }),
}));
jest.mock('../src/store/selectors/pubkySelectors.ts', () => ({ getPubkyName: () => 'Test Pubky' }));
const mockT = (key: string, options?: Record<string, string>): string =>
	options ? `${key} ${JSON.stringify(options)}` : key;
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: mockT }) }));
jest.mock('styled-components/native', () => ({
	useTheme: () => ({ colors: { input: '#525252', blue: '#0085FF', background: '#000000' } }),
}));
jest.mock('react-native-reanimated', () => ({
	__esModule: true,
	default: { View: require('react-native').View, createAnimatedComponent: (component: unknown) => component },
	useSharedValue: (initialValue: unknown) =>
		require('react').useState(() => ({
			value: initialValue,
			get() {
				return this.value;
			},
			set(value: unknown) {
				this.value = value;
			},
		}))[0],
	useAnimatedStyle: () => ({}),
	withSpring: (value: number) => value,
	withTiming: (value: number, _config?: unknown, callback?: (finished: boolean) => void) => {
		callback?.(true);
		return value;
	},
	withSequence: (...values: number[]) => values.at(-1),
	isSharedValue: () => false,
	isWorkletFunction: () => false,
	useHandler: () => ({ context: {} }),
	useEvent: () => jest.fn(),
	useComposedEventHandler: () => undefined,
}));
jest.mock('react-native-worklets', () => ({
	scheduleOnRN: (callback: () => void) => callback(),
	scheduleOnUI: jest.fn(),
}));
jest.mock('@react-navigation/native', () => ({}));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
jest.mock('../src/sheets/sheetNavigation.tsx', () => ({ hideActiveSheet: jest.fn() }));
jest.mock('../src/components/AppHeader.tsx', () => ({ HEADER_HEIGHT: 56 }));
jest.mock('../src/components/LinearGradient.tsx', () => ({
	LinearGradient: require('react-native').View,
	RadialGradient: require('react-native').View,
}));
jest.mock('../src/theme/components.ts', () => ({
	ThemedView: require('react-native').View,
	ActivityIndicator: require('react-native').View,
}));
jest.mock('../src/components/Button.tsx', () => {
	const ReactMock = require('react');
	const { Pressable, Text } = require('react-native');
	return {
		__esModule: true,
		default: ({ text, ...props }: { text: string }) =>
			ReactMock.createElement(Pressable, props, ReactMock.createElement(Text, null, text)),
	};
});
jest.mock('../src/components/PermissionCard.tsx', () => ({
	__esModule: true,
	default: require('react-native').View,
}));
jest.mock('../src/components/AuthIdentity.tsx', () => ({
	__esModule: true,
	default: ({ fullWidth }: { fullWidth?: boolean }) =>
		require('react').createElement(require('react-native').View, {
			testID: fullWidth ? 'mock-auth-identity-full' : 'mock-auth-identity',
		}),
}));
jest.mock('../src/components/SafeAreaInset.tsx', () => ({ __esModule: true, default: () => null }));
jest.mock('../src/components/CircularProgressBar.tsx', () => ({
	__esModule: true,
	default: () => require('react').createElement(require('react-native').View, { testID: 'PasskeyTimer' }),
}));
jest.mock('../src/theme/typography', () => {
	const { Text } = require('react-native');
	return { TextBaseB: Text, TextBaseM: Text, TextSmM: Text, TextXsM: Text, TextLgSb: Text };
});
jest.mock('../src/icons/index.ts', () => ({
	ArrowLeft: () => null,
	CheckCircle: () => null,
	Folder: () => null,
	UserCheck: () => null,
	Eye: () => null,
	Pencil: () => null,
	Lock: () => null,
	Globe: () => null,
	List: () => null,
	Shield: (props: Record<string, unknown>) =>
		require('react').createElement(require('react-native').View, props),
}));
jest.mock('../src/components/AuthSummary.tsx', () => ({
	__esModule: true,
	default: (props: unknown) =>
		require('react').createElement(require('react-native').View, {
			...(props as object),
			testID: 'mock-auth-summary',
		}),
}));
jest.mock('../src/components/SwipeToConfirm.tsx', () => ({
	__esModule: true,
	default: ({ onConfirm, loading, ...props }: { onConfirm: () => Promise<void>; loading: boolean }) =>
		require('react').createElement(require('react-native').Pressable, {
			...props,
			disabled: loading,
			onPress: onConfirm,
		}),
}));

const RELAY = 'https://httprelay.example.com/inbox';
const props = { requestId: 'request-1', rpId: 'pubky.app', envelope: 'E', pubky: 'z32-pubky' };

const prepared = (capabilities: AuthCapability[], rpId = 'pubky.app') => ({
	requestId: 'request-1',
	rpId,
	pubky: 'z32-pubky',
	storeKey: 'pk:z32-pubky',
	envelope: { nonce: new Uint8Array(16), exp: 0, url: 'pubkyauth://signin_grant' },
	payload: {
		pubky: 'pk:z32-pubky',
		authUrl: 'pubkyauth://signin_grant',
		authDetails: { kind: 'signin_grant', client_id: rpId, relay: RELAY, capabilities },
	},
});

const renderConsent = async (
	capabilities: AuthCapability[] = [{ path: '/pub/pubky.app/', permission: 'rw' }],
	rpId = 'pubky.app',
) => {
	jest.mocked(preparePasskeyRequest).mockResolvedValue(ok(prepared(capabilities, rpId)) as never);
	render(
		<GestureHandlerRootView>
			<PasskeyConsent {...props} rpId={rpId} />
		</GestureHandlerRootView>,
	);
	await act(async () => {});
};

const drag = (translationY: number, velocityY = 0): void => {
	act(() => {
		fireGestureHandler(getByGestureTestId('SheetDragPan'), [
			{ state: State.BEGAN, translationY: 0 },
			{ state: State.ACTIVE, translationY: 12 },
			{ state: State.ACTIVE, translationY },
			{ state: State.END, translationY, velocityY },
		]);
	});
};

const swipe = async (): Promise<void> => {
	await act(async () => {
		fireEvent.press(screen.getByTestId('PasskeyConsentAuthorizeButton'));
	});
};

const hardwareBack = (): void => {
	const calls = jest.mocked(BackHandler.addEventListener).mock.calls;
	act(() => {
		calls[calls.length - 1][1]({ type: 'hardwareBackPress', timeStamp: 0 } as never);
	});
};

describe('PasskeyConsent', () => {
	beforeEach(() => {
		jest.useFakeTimers();
		jest.clearAllMocks();
		mockAlwaysShowDetails = false;
		mockManagedPubky = undefined;
		jest.mocked(getAutoAuthFromStore).mockReturnValue(false);
		jest.spyOn(BackHandler, 'addEventListener').mockReturnValue({ remove: jest.fn() });
		jest.mocked(approvePasskeyRequest).mockResolvedValue(ok('success') as never);
	});

	afterEach(() => {
		cleanup();
		jest.clearAllTimers();
		jest.useRealTimers();
		jest.restoreAllMocks();
	});

	it('shows summary, identity, and header verified shield in basics for a known rpId without the verified site card', async () => {
		await renderConsent();
		expect(screen.getByText('auth.authorize')).toBeTruthy();
		expect(screen.getByTestId('mock-auth-summary').props).toMatchObject({
			authorized: false,
			capabilities: [{ path: '/pub/pubky.app/', permission: 'rw' }],
		});
		const headerShield = screen.getByTestId('PasskeyConsentHeaderVerifiedShield');
		expect(headerShield.props.accessibilityLabel).toBe('passkey.verifiedOrigin');
		expect(headerShield.props.accessibilityRole).toBe('image');
		expect(screen.queryByTestId('PasskeyConsentVerifiedSite')).toBeNull();
		expect(screen.queryByTestId('PasskeyConsentVerifiedShield')).toBeNull();
		expect(screen.getByTestId('mock-auth-identity')).toBeTruthy();
		expect(screen.getByTestId('PasskeyConsentShowDetailsButton')).toBeTruthy();
		expect(screen.getByTestId('PasskeyTimer')).toBeTruthy();
		expect(screen.queryByTestId('PasskeyConsentExpectedIdentity')).toBeNull();
		expect(screen.queryByText('/pub/pubky.app/')).toBeNull();
		expect(screen.queryByText(RELAY)).toBeNull();
		expect(screen.queryByTestId('passkey-back-button')).toBeNull();
	});

	it('warns in both views of a request that includes the files of a pubky Ring manages', async () => {
		mockManagedPubky = 'pk:z32-pubky';
		await renderConsent([{ path: '/pub/', permission: 'rw' }]);
		expect(isManagedHere).toHaveBeenCalledWith('pk:z32-pubky');
		expect(screen.getByRole('alert')).toHaveTextContent('auth.managementFilesWarning');
		fireEvent.press(screen.getByTestId('PasskeyConsentShowDetailsButton'));
		expect(screen.getByTestId('PasskeyConsentManagementFilesWarning')).toBeVisible();
		await swipe();
		expect(approvePasskeyRequest).toHaveBeenCalled();
	});

	it('closes the sheet by a drag on the basic view with the warning only from the top', async () => {
		mockManagedPubky = 'pk:z32-pubky';
		await renderConsent([{ path: '/pub/', permission: 'rw' }]);
		expect(screen.getByTestId('PasskeyConsentManagementFilesWarning')).toBeVisible();
		const body = screen.getByTestId('PasskeyConsentDetailsScrollView');
		fireEvent.scroll(body, { nativeEvent: { contentOffset: { x: 0, y: 40 } } });
		drag(400);
		expect(cancelPasskeyRequest).not.toHaveBeenCalled();
		fireEvent.scroll(body, { nativeEvent: { contentOffset: { x: 0, y: 0 } } });
		drag(400);
		expect(cancelPasskeyRequest).toHaveBeenCalledWith('request-1', 'User cancelled');
	});

	it('does not warn for a pubky Ring does not manage', async () => {
		await renderConsent([{ path: '/pub/', permission: 'rw' }]);
		expect(screen.queryByTestId('PasskeyConsentManagementFilesWarning')).toBeNull();
	});

	it.each(['staging.pubky.app', 'PUBKY.APP.'])(
		'shows the header verified shield on basics for known rpId %s',
		async rpId => {
			await renderConsent(undefined, rpId);
			expect(screen.getByTestId('PasskeyConsentHeaderVerifiedShield')).toBeTruthy();
		},
	);

	it.each(['pubkyy.app', 'localhost', 'notes.example.org'])(
		'omits the header verified shield on basics for unknown but valid rpId %s',
		async rpId => {
			await renderConsent(undefined, rpId);
			expect(screen.queryByTestId('PasskeyConsentHeaderVerifiedShield')).toBeNull();
			expect(screen.queryByTestId('passkey-back-button')).toBeNull();
			fireEvent.press(screen.getByTestId('PasskeyConsentShowDetailsButton'));
			expect(screen.getByTestId('PasskeyConsentVerifiedSite')).toBeTruthy();
		},
	);

	it('shows the verified site with shield, folders and relay behind Show Details and omits expected identity (#407)', async () => {
		await renderConsent();
		fireEvent.press(screen.getByTestId('PasskeyConsentShowDetailsButton'));
		const details = screen.getByTestId('PasskeyConsentDetailsScrollView');
		const site = within(details).getByTestId('PasskeyConsentVerifiedSite');
		expect(within(site).getByText('passkey.requestingSite')).toBeTruthy();
		expect(within(site).getByText('pubky.app')).toBeTruthy();
		expect(within(site).getByTestId('PasskeyConsentVerifiedShield')).toBeTruthy();
		expect(within(site).getByText('passkey.verifiedByBrowser')).toBeTruthy();
		expect(within(details).getByText('/pub/pubky.app/')).toBeTruthy();
		expect(within(within(details).getByTestId('PasskeyConsentRelay')).getByText(RELAY)).toBeTruthy();
		expect(within(details).getByText('auth.trustWarning')).toBeTruthy();
		expect(screen.getByTestId('mock-auth-identity-full')).toBeTruthy();
		expect(screen.queryByTestId('PasskeyConsentExpectedIdentity')).toBeNull();
		expect(screen.queryByTestId('PasskeyConsentShowDetailsButton')).toBeNull();
		expect(screen.queryByTestId('PasskeyConsentHeaderVerifiedShield')).toBeNull();
		fireEvent.press(screen.getByTestId('passkey-back-button'));
		expect(screen.getByTestId('PasskeyConsentShowDetailsButton')).toBeTruthy();
		expect(screen.getByTestId('PasskeyConsentHeaderVerifiedShield')).toBeTruthy();
		expect(screen.queryByTestId('PasskeyConsentVerifiedSite')).toBeNull();
		expect(cancelPasskeyRequest).not.toHaveBeenCalled();
	});

	it('opens details first when the Show Details preference is on', async () => {
		mockAlwaysShowDetails = true;
		await renderConsent();
		expect(screen.getByTestId('PasskeyConsentVerifiedSite')).toBeTruthy();
		expect(screen.queryByTestId('PasskeyConsentShowDetailsButton')).toBeNull();
	});

	it('returns from details on hardware back, then cancels from basics', async () => {
		await renderConsent();
		fireEvent.press(screen.getByTestId('PasskeyConsentShowDetailsButton'));
		hardwareBack();
		expect(screen.getByTestId('PasskeyConsentShowDetailsButton')).toBeTruthy();
		expect(cancelPasskeyRequest).not.toHaveBeenCalled();
		hardwareBack();
		expect(cancelPasskeyRequest).toHaveBeenCalledWith('request-1', 'User cancelled');
	});

	it('has no Deny: dragging the sheet down cancels instead', async () => {
		await renderConsent();
		expect(screen.queryByText('auth.deny')).toBeNull();
		expect(screen.getByTestId('PasskeyConsentDetailsScrollView').type).toBe('View');
		drag(100);
		expect(cancelPasskeyRequest).not.toHaveBeenCalled();
		drag(400);
		expect(cancelPasskeyRequest).toHaveBeenCalledWith('request-1', 'User cancelled');
	});

	it.each([
		['the sheet is flung downward', () => drag(60, 1500)],
		['the backdrop is tapped', () => fireEvent.press(screen.getByTestId('SheetBackdrop'))],
	])('cancels when %s', async (_label, trigger) => {
		await renderConsent();
		trigger();
		expect(cancelPasskeyRequest).toHaveBeenCalledWith('request-1', 'User cancelled');
	});

	it('scrolls the details first and closes only from the top', async () => {
		await renderConsent();
		fireEvent.press(screen.getByTestId('PasskeyConsentShowDetailsButton'));
		const details = screen.getByTestId('PasskeyConsentDetailsScrollView');
		expect(details.type).toBe('RCTScrollView');
		fireEvent.scroll(details, { nativeEvent: { contentOffset: { x: 0, y: 120 } } });
		drag(400);
		expect(cancelPasskeyRequest).not.toHaveBeenCalled();
		fireEvent.scroll(details, { nativeEvent: { contentOffset: { x: 0, y: 0 } } });
		drag(400);
		expect(cancelPasskeyRequest).toHaveBeenCalledWith('request-1', 'User cancelled');
	});

	it('times out after 60 seconds without restarting when details open', async () => {
		await renderConsent();
		act(() => {
			jest.advanceTimersByTime(30000);
		});
		fireEvent.press(screen.getByTestId('PasskeyConsentShowDetailsButton'));
		act(() => {
			jest.advanceTimersByTime(30000);
		});
		expect(cancelPasskeyRequest).toHaveBeenCalledTimes(1);
		expect(cancelPasskeyRequest).toHaveBeenCalledWith('request-1', 'Consent timed out');
	});

	it('hands the assertion back straight after the swipe, with no success state', async () => {
		let release!: () => void;
		jest.mocked(approvePasskeyRequest).mockImplementationOnce(
			() =>
				new Promise(resolve => {
					release = () => resolve(ok('success'));
				}),
		);
		await renderConsent();
		await swipe();
		expect(approvePasskeyRequest).toHaveBeenCalledWith(
			expect.objectContaining({ approvedCapabilities: undefined, dispatch: mockDispatch }),
		);
		expect(screen.getByTestId('PasskeyConsentAuthorizeButton')).toBeDisabled();
		expect(screen.queryByTestId('PasskeyTimer')).toBeNull();
		await act(async () => {
			release();
		});
		expect(screen.queryByText('auth.authorizedTitle')).toBeNull();
		expect(screen.queryByTestId('PasskeyConsentSuccessButton')).toBeNull();
		hardwareBack();
		expect(cancelPasskeyRequest).not.toHaveBeenCalled();
	});

	it('approves with the encryption choice from details', async () => {
		mockAlwaysShowDetails = true;
		await renderConsent([
			{ path: '/priv/chat/', permission: 'rwe' },
			{ path: '/pub/keys/', permission: 'e' },
		]);
		fireEvent.press(screen.getByTestId('AuthEncryptionToggle'));
		await swipe();
		expect(approvePasskeyRequest).toHaveBeenCalledWith(
			expect.objectContaining({ approvedCapabilities: '/priv/chat/:rw' }),
		);
	});

	it('returns to consent when device authentication is cancelled', async () => {
		jest.mocked(approvePasskeyRequest).mockResolvedValueOnce(err(new DeviceAuthError('cancelled')));
		await renderConsent();
		await swipe();
		expect(screen.getByTestId('PasskeyConsentAuthorizeButton')).not.toBeDisabled();
		expect(screen.getByTestId('PasskeyTimer')).toBeTruthy();
		expect(cancelPasskeyRequest).not.toHaveBeenCalled();
	});

	it('ends via refusal instead of offering another swipe when approval is aborted after device auth', async () => {
		jest.mocked(approvePasskeyRequest).mockResolvedValueOnce(err('approval_failed'));
		await renderConsent();
		await swipe();
		expect(refusePasskeyRequest).toHaveBeenCalledWith({
			requestId: 'request-1',
			envelope: props.envelope,
			rpId: props.rpId,
			reason: 'approval_failed',
		});
		expect(screen.queryByTestId('PasskeyConsentAuthorizeButton')).toBeNull();
		expect(screen.getByTestId('PasskeyConsentLoading')).toBeTruthy();
		expect(cancelPasskeyRequest).not.toHaveBeenCalled();
	});

	it.each(['client_id_mismatch', 'browser_not_allowed', 'origin_mismatch'])(
		'refuses a %s request at once, with no error sheet or verified shield',
		async reason => {
			const { PasskeyRequestRejection } = jest.requireMock('../src/passkey/request');
			jest.mocked(preparePasskeyRequest).mockResolvedValue(err(new PasskeyRequestRejection(reason)));
			render(
				<GestureHandlerRootView>
					<PasskeyConsent {...props} />
				</GestureHandlerRootView>,
			);
			await act(async () => {});
			expect(refusePasskeyRequest).toHaveBeenCalledWith({
				requestId: 'request-1',
				envelope: props.envelope,
				rpId: props.rpId,
				reason,
			});
			expect(screen.getByTestId('PasskeyConsentLoading')).toBeTruthy();
			expect(screen.queryByTestId('PasskeyConsentHeaderVerifiedShield')).toBeNull();
			drag(400);
			expect(cancelPasskeyRequest).not.toHaveBeenCalled();
		},
	);

	it.each<{
		scenario: string;
		makeError: (Rejection: new (reason: string) => Error) => string | Error;
		expectedReason: string;
	}>([
		{
			scenario: 'approval fails after the swipe',
			makeError: () => 'relay unreachable',
			expectedReason: 'approval_failed',
		},
		{
			scenario: 'approvePasskeyRequest returns a replayed rejection (L4)',
			makeError: Rejection => new Rejection('replayed'),
			expectedReason: 'replayed',
		},
		{
			scenario: 'approvePasskeyRequest returns an expired rejection (H050)',
			makeError: Rejection => new Rejection('expired'),
			expectedReason: 'expired',
		},
	])('refuses with $expectedReason when $scenario', async ({ makeError, expectedReason }) => {
		const { PasskeyRequestRejection } = jest.requireMock('../src/passkey/request');
		jest
			.mocked(approvePasskeyRequest)
			.mockResolvedValueOnce(err(makeError(PasskeyRequestRejection)) as never);
		await renderConsent();
		await swipe();
		expect(refusePasskeyRequest).toHaveBeenCalledWith(expect.objectContaining({ reason: expectedReason }));
		expect(cancelPasskeyRequest).not.toHaveBeenCalled();
	});

	it('refuses cleanly if preparePasskeyRequest rejects instead of hanging on the loading spinner', async () => {
		jest.mocked(preparePasskeyRequest).mockRejectedValueOnce(new Error('MMKV open failed'));
		render(
			<GestureHandlerRootView>
				<PasskeyConsent {...props} />
			</GestureHandlerRootView>,
		);
		await act(async () => {});
		expect(refusePasskeyRequest).toHaveBeenCalledWith({
			requestId: 'request-1',
			envelope: props.envelope,
			rpId: props.rpId,
			reason: 'approval_failed',
		});
		expect(cancelPasskeyRequest).not.toHaveBeenCalled();
	});

	it('preserves props.refusal when preparePasskeyRequest rejects for an already-refused caller', async () => {
		jest.mocked(preparePasskeyRequest).mockRejectedValueOnce(new Error('MMKV open failed'));
		render(
			<GestureHandlerRootView>
				<PasskeyConsent {...props} refusal="browser_not_allowed" />
			</GestureHandlerRootView>,
		);
		await act(async () => {});
		expect(refusePasskeyRequest).toHaveBeenCalledWith({
			requestId: 'request-1',
			envelope: props.envelope,
			rpId: props.rpId,
			reason: 'browser_not_allowed',
		});
	});

	it('refuses with approval_failed if approvePasskeyRequest rejects after the swipe', async () => {
		jest.mocked(approvePasskeyRequest).mockRejectedValueOnce(new Error('Keystore signing failed'));
		await renderConsent();
		await swipe();
		expect(refusePasskeyRequest).toHaveBeenCalledWith({
			requestId: 'request-1',
			envelope: props.envelope,
			rpId: props.rpId,
			reason: 'approval_failed',
		});
		expect(screen.getByTestId('PasskeyConsentLoading')).toBeTruthy();
		expect(cancelPasskeyRequest).not.toHaveBeenCalled();
	});

	it('skips consent with Auto Auth, as scanning does', async () => {
		jest.mocked(getAutoAuthFromStore).mockReturnValue(true);
		await renderConsent();
		expect(approvePasskeyRequest).toHaveBeenCalledTimes(1);
		expect(screen.getByTestId('PasskeyConsentAuthorizeButton')).toBeDisabled();
		expect(cancelPasskeyRequest).not.toHaveBeenCalled();
	});
});
