import React from 'react';
import {
	AppState,
	BackHandler,
	DeviceEventEmitter,
	Dimensions,
	NativeModules,
	Platform,
	StyleSheet,
} from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { act, cleanup, cleanupAsync, fireEvent, render, screen, within } from '@testing-library/react-native';
import { err, ok, type Result } from '@synonymdev/result';
import { showToast } from '@synonymdev/react-native-toast';
import {
	auth,
	authWithCapabilities,
	dispatchResume,
	getPublicKeyFromSecretKey,
	republishHomeserver,
	signIn,
	signUp,
} from '@synonymdev/react-native-pubky';
import type { PubkyAuthDetails } from '@synonymdev/react-native-pubky';
import ConfirmAuth, { ConfirmAuthRequest } from '../src/screens/ConfirmAuth';
import { authLink } from '../src/authLink/native';
import { performAuth } from '../src/utils/pubky';
import { getPubkySigningSecret, setSessionSecret } from '../src/utils/keychain';
import { getPubkyDataFromStore } from '../src/utils/store-helpers';
import { syncAuthorizedGrantsAfterAuth } from '../src/utils/authorizedGrants';
import { openXCancel, openXSuccess, openXError } from '../src/utils/xCallback';
import { publishPasskeyReadyHint } from '../src/passkey/readyHint';
import { hideSheet } from '../src/sheets/sheetNavigation';
import { beginAuthReview, noteLinkReview } from '../src/utils/authReview';
import { defaultPubkyState } from '../src/store/shapes/pubky';
import type { AuthCapability } from '../src/utils/authCapabilities';
import { InputAction, type AuthParams, type XCallbackParams } from '../src/utils/inputParser';
import { checkNetworkConnection, sleep } from '../src/utils/helpers';
import {
	allowRevokedApp,
	approveDispatchEnrollment,
	DispatchError,
	dispatchTurn,
	holdWhileLeaving,
	noteOutdatedShown,
	openDispatchStore,
	resumeDispatch,
	reviewDispatchEnrollment,
	showResult,
	watchDispatchTurns,
	type DispatchEnrollmentReview,
} from '../src/utils/dispatch';

const mockDispatch = jest.fn();
const mockGoBack = jest.fn();
let mockStackIndex = 0;
let mockAlwaysShowDetails = false;
let mockRequireDeviceAuth = false;
// By default as the user closes it. A newer link's sheet resets the routes to `payload` instead.
let mockDismissSheet: ((action?: 'POP' | 'RESET', payload?: object) => void) | undefined;

jest.mock('immer', () => jest.requireActual('../node_modules/immer/dist/cjs/index.js'));
jest.mock('../src/authLink/native', () => ({
	...jest.requireActual('../src/authLink/native'),
	authLink: { beginApproval: jest.fn(async () => true), endApproval: jest.fn() },
}));

jest.mock('@synonymdev/react-native-pubky', () => ({
	...jest.requireActual('@synonymdev/react-native-pubky'),
	auth: jest.fn(),
	authWithCapabilities: jest.fn(),
	dispatchResume: jest.fn(),
	getPublicKeyFromSecretKey: jest.fn(),
	signIn: jest.fn(),
	signUp: jest.fn(),
	republishHomeserver: jest.fn(),
}));
jest.mock('@synonymdev/react-native-toast', () => ({ showToast: jest.fn() }));

jest.mock('react-redux', () => ({
	useDispatch: () => mockDispatch,
	useSelector: (selector: (state: unknown) => unknown) =>
		selector({ settings: { alwaysShowAuthDetails: mockAlwaysShowDetails } }),
}));

jest.mock('../src/store/selectors/pubkySelectors.ts', () => ({
	getPubkyName: () => 'Test Pubky',
}));
jest.mock('../src/store/selectors/authorizedGrantsSelectors.ts', () => ({
	getAuthorizedGrantCount: () => 0,
}));
jest.mock('../src/store/slices/pubkysSlice', () => ({
	addSession: (payload: unknown) => ({ type: 'pubky/addSession', payload }),
	setSignedUp: (payload: unknown) => ({ type: 'pubky/setSignedUp', payload }),
	setHomeserver: (payload: unknown) => ({ type: 'pubky/setHomeserver', payload }),
}));
jest.mock('../src/utils/keychain', () => ({
	getPubkySigningSecret: jest.fn(),
	setSessionSecret: jest.fn(),
}));
jest.mock('../src/utils/store-helpers', () => ({
	getPubkyDataFromStore: jest.fn(),
	getStore: () => ({ settings: { requireDeviceAuth: mockRequireDeviceAuth } }),
}));
jest.mock('../src/utils/authorizedGrants.ts', () => ({ syncAuthorizedGrantsAfterAuth: jest.fn() }));
jest.mock('../src/utils/helpers.ts', () => ({
	checkNetworkConnection: jest.fn(async () => true),
	sleep: jest.fn(async () => undefined),
}));
jest.mock('../src/utils/xCallback.ts', () => ({
	openXSuccess: jest.fn(async () => true),
	openXError: jest.fn().mockResolvedValue(true),
	openXCancel: jest.fn(async () => true),
}));
jest.mock('../src/passkey/readyHint.ts', () => ({
	publishPasskeyReadyHint: jest.fn(async () => false),
}));
jest.mock('../src/sheets/sheetNavigation.tsx', () => ({ hideSheet: jest.fn() }));
jest.mock('../src/utils/dispatch.ts', () => ({
	isDispatchEnrollmentUrl: (url: string) => url.includes('x-pubky-dispatch-request='),
	reviewDispatchEnrollment: jest.fn(),
	approveDispatchEnrollment: jest.fn(),
	allowRevokedApp: jest.fn(),
	openDispatchStore: jest.fn(async () => ({ isErr: () => false, isOk: () => true, value: { dir: '/d', key: 'k' } })),
	noteOutdatedShown: jest.fn(),
	resumeDispatch: jest.fn(async () => ({ isOk: () => true })),
	holdWhileLeaving: jest.fn(),
	dispatchTurn: jest.fn(async () => undefined),
	watchDispatchTurns: jest.fn(() => jest.fn()),
	DispatchError: jest.requireActual('../src/utils/dispatch.ts').DispatchError,
	isLongRefusal: jest.requireActual('../src/utils/dispatch.ts').isLongRefusal,
	OUTDATED_REVIEW: jest.requireActual('../src/utils/dispatch.ts').OUTDATED_REVIEW,
	refuseManagedPubky: jest.requireActual('../src/utils/dispatch.ts').refuseManagedPubky,
	showResult: jest.fn(jest.requireActual('../src/utils/dispatch.ts').showResult),
	toastTime: jest.requireActual('../src/utils/dispatch.ts').toastTime,
}));
jest.mock('uuid', () => ({ v5: () => 'replacement-session' }));

jest.mock('../src/i18n', () => ({
	__esModule: true,
	default: { t: (key: string) => key },
}));
jest.mock('react-i18next', () => ({
	useTranslation: () => ({
		t: (key: string, options?: Record<string, string>) =>
			options ? `${key} ${JSON.stringify(options)}` : key,
	}),
}));
jest.mock('styled-components/native', () => ({
	useTheme: () => ({
		colors: { input: '#333333', pubkyApp: '#ccff00', primaryForeground: '#000000', primary: '#ffffff' },
	}),
}));
jest.mock('react-native-reanimated', () => ({
	__esModule: true,
	default: { View: require('react-native').View },
	useSharedValue: (initialValue: number) =>
		require('react').useState(() => ({
			value: initialValue,
			get() {
				return this.value;
			},
			set(value: number) {
				this.value = value;
			},
		}))[0],
	useAnimatedStyle: () => ({}),
	withTiming: (value: number) => value,
	withSequence: (...values: number[]) => values.at(-1),
}));

jest.mock('react-native-worklets', () => ({ scheduleOnRN: (callback: () => void) => callback() }));
jest.mock('@react-navigation/native', () => ({
	useFocusEffect: (effect: () => void | (() => void)) => require('react').useEffect(effect, [effect]),
	useNavigation: () => ({ goBack: mockGoBack }),
	useIsFocused: () => true,
	useNavigationState: (selector: (state: unknown) => unknown) =>
		selector({ routeNames: ['Scanner', 'SelectPubky', 'ConfirmAuth'], index: mockStackIndex }),
}));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
jest.mock('../src/components/AppHeader.tsx', () => ({ HEADER_HEIGHT: 56 }));
jest.mock('../src/components/LinearGradient.tsx', () => ({
	LinearGradient: require('react-native').View,
	RadialGradient: require('react-native').View,
}));
jest.mock('../src/theme/components.ts', () => ({ ThemedView: require('react-native').View }));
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
	default: () =>
		require('react').createElement(require('react-native').View, { testID: 'mock-auth-identity' }),
}));
jest.mock('../src/components/SafeAreaInset.tsx', () => ({ __esModule: true, default: () => null }));
jest.mock('../src/components/CircularProgressBar.tsx', () => ({
	__esModule: true,
	default: () =>
		require('react').createElement(require('react-native').View, { testID: 'AuthHeaderProgress' }),
}));
jest.mock('../src/theme/typography', () => {
	const { Text } = require('react-native');
	return { TextBaseB: Text, TextSmM: Text, TextXsM: Text, TextLgSb: Text };
});
jest.mock('../src/icons/index.ts', () => ({
	ArrowLeft: () => null,
	Check: () => null,
	CheckCircle: () => null,
	Folder: () => null,
	Info: () => null,
	Key: () => null,
	UserCheck: () => null,
	Eye: () => null,
	Pencil: () => null,
	Lock: () => null,
	Globe: () => null,
	List: () => null,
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
	default: ({ onConfirm, loading, ...props }: { onConfirm: () => Promise<void>; loading: boolean }) => {
		// A gesture lives as long as the control it began on, and calls what that was given last.
		const swipe = require('react').useRef(false);
		return require('react').createElement(require('react-native').Pressable, {
			...props,
			disabled: loading,
			onPress: onConfirm,
			onPressIn: () => {
				swipe.current = true;
			},
			onPressOut: () => (swipe.current ? onConfirm() : undefined),
		});
	},
}));

const renderRequest = (
	capabilities: AuthCapability[],
	xCallback?: { xSuccess?: string; xCancel?: string },
	expectedSigner?: string,
	isDeeplink?: boolean,
	managementWarning?: boolean,
): string => {
	const caps = capabilities.map(({ path, permission }) => `${path}:${permission}`).join(',');
	const authUrl = `pubkyauth://signin_grant?caps=${encodeURIComponent(caps)}&relay=https%3A%2F%2Frelay.example.com%2Finbox&cid=example.app&cpk=client-pubky&af=v1&epk=ephemeral-key${expectedSigner ? `&spk=${expectedSigner}` : ''}`;
	const authDetails: PubkyAuthDetails = {
		kind: 'signin_grant',
		client_id: 'example.app',
		relay: 'https://relay.example.com/inbox',
		approval_format: 'signed_approval_v1',
		ephemeral_public_key: 'ephemeral-key',
		capabilities,
	};
	return mountRequest(authUrl, authDetails, xCallback, isDeeplink, managementWarning);
};

const mountRequest = (
	authUrl: string,
	authDetails: PubkyAuthDetails,
	xCallback?: XCallbackParams,
	isDeeplink?: boolean,
	managementWarning?: boolean,
): string => {
	render(
		<ConfirmAuth
			route={
				{ params: { pubky: 'test-pubky', authUrl, authDetails, xCallback, isDeeplink, managementWarning } } as never
			}
			navigation={
				{
					getParent: () => ({
						addListener: (_event: string, listener: (event: unknown) => void) => {
							mockDismissSheet = (type = 'POP', payload) => listener({ data: { action: { type, payload } } });
							return jest.fn();
						},
					}),
				} as never
			}
		/>,
	);
	return authUrl;
};

const approve = async (): Promise<void> => {
	await act(async () => {
		fireEvent.press(screen.getByTestId('ConfirmAuthAuthorizeButton'));
	});
};

describe('ConfirmAuth v14 integration', () => {
	beforeEach(() => {
		jest.useFakeTimers();
		jest.clearAllMocks();
		mockAlwaysShowDetails = false;
		mockStackIndex = 0;
		mockRequireDeviceAuth = false;
		AppState.currentState = 'active';
		NativeModules.DeviceAuthentication = { authenticate: jest.fn(async () => true), cancel: jest.fn() };
		jest.spyOn(console, 'log').mockImplementation(() => undefined);
		jest.spyOn(console, 'error').mockImplementation(() => undefined);
		jest.mocked(auth).mockReset().mockResolvedValue(ok([]));
		jest.mocked(authWithCapabilities).mockReset().mockResolvedValue(ok('success'));
		jest.mocked(getPubkySigningSecret).mockResolvedValue(ok('identity-secret'));
		jest.mocked(getPubkyDataFromStore).mockReturnValue({
			...defaultPubkyState,
			signedUp: true,
			homeserver: 'homeserver.example',
		});
		jest.mocked(republishHomeserver).mockResolvedValue(ok('success'));
		jest.mocked(signIn).mockResolvedValue(
			ok({
				homeserver: 'homeserver.example',
				pubky: 'test-pubky',
				client_id: 'app.pubkyring',
				grant_secret: 'management-secret',
				grant_id: 'management-grant',
				capabilities: ['/:rw'],
				token_expires_at: 1_800_000_000,
				grant_expires_at: 1_800_000_000,
				created_at: 1_700_000_000,
			}),
		);
		jest.mocked(setSessionSecret).mockResolvedValue(ok('management-secret'));
		jest.mocked(syncAuthorizedGrantsAfterAuth).mockResolvedValue(undefined);
	});

	afterEach(() => {
		// What a run says would take the place of any other toast at once.
		expect(jest.mocked(showResult).mock.calls).toEqual(jest.mocked(showToast).mock.calls);
		cleanup();
		jest.runOnlyPendingTimers();
		jest.clearAllTimers();
		jest.useRealTimers();
		jest.restoreAllMocks();
	});

	describe('Android sign-in link', () => {
		const authUrl = 'pubkyauth://signin?relay=https%3A%2F%2Frelay.example&secret=request';
		const changeState = (state: 'active' | 'background'): void => {
			AppState.currentState = state;
			const change = jest
				.mocked(AppState.addEventListener)
				.mock.calls.filter(([event]) => event === 'change')
				.at(-1)![1];
			change(state);
		};
		const renderLink = (
			chooseAgain?: () => void,
			capabilities: AuthCapability[] = [],
			managementWarning?: boolean,
		) => {
			jest.replaceProperty(Platform, 'OS', 'android');
			const link = { requestId: 'current', close: jest.fn(), chooseAgain };
			render(
				<GestureHandlerRootView>
					<ConfirmAuthRequest
						link={link}
						payload={{
							pubky: 'test-pubky',
							authUrl,
							authDetails: {
								kind: 'signin',
								relay: 'https://relay.example',
								secret: 'request',
								capabilities,
							},
							isDeeplink: true,
							managementWarning,
						}}
					/>
				</GestureHandlerRootView>,
			);
			return link;
		};

		it('waits for approval, shows success briefly and closes only the link', async () => {
			const { close } = renderLink();
			expect(auth).not.toHaveBeenCalled();
			expect(screen.getByTestId('mock-auth-identity')).toBeVisible();
			expect(screen.queryByTestId('ConfirmAuthIdentityVerification')).toBeNull();
			await approve();
			expect(auth).toHaveBeenCalledWith(authUrl, 'identity-secret');
			expect(publishPasskeyReadyHint).toHaveBeenCalledWith({ authUrl, isDeeplink: true });
			expect(syncAuthorizedGrantsAfterAuth).toHaveBeenCalledTimes(1);
			expect(screen.getByText('auth.authorizedTitle')).toBeVisible();
			expect(close).not.toHaveBeenCalled();
			act(() => {
				jest.advanceTimersByTime(500);
			});
			expect(close).toHaveBeenCalledTimes(1);
			expect(openXCancel).not.toHaveBeenCalled();
			expect(hideSheet).not.toHaveBeenCalled();
		});

		it('warns of write access to the files Ring manages the pubky with, until the approval', async () => {
			renderLink(undefined, [], true);
			expect(screen.getByTestId('ConfirmAuthManagementFilesWarning')).toBeVisible();
			await approve();
			expect(screen.queryByTestId('ConfirmAuthManagementFilesWarning')).toBeNull();
		});

		it('has what the runs say wait from before the sheet closes', async () => {
			const { close } = renderLink();
			expect(holdWhileLeaving).not.toHaveBeenCalled();
			await approve();
			expect(holdWhileLeaving).toHaveBeenCalledTimes(1);
			expect(close).not.toHaveBeenCalled();
		});

		it('ends at its deadline also while a newer link opens in the full app', () => {
			const { close } = renderLink();
			beginAuthReview();
			act(() => {
				jest.advanceTimersByTime(60000);
			});
			expect(close).toHaveBeenCalledTimes(1);
		});

		it('closes immediately if the sheet is hidden during the success animation', async () => {
			const { close } = renderLink();
			await approve();
			expect(close).not.toHaveBeenCalled();
			act(() => changeState('background'));
			expect(close).toHaveBeenCalledTimes(1);
			act(() => jest.advanceTimersByTime(500));
			expect(close).toHaveBeenCalledTimes(1);
		});

		it('keeps the link open for a retry after device authentication is cancelled', async () => {
			mockRequireDeviceAuth = true;
			NativeModules.DeviceAuthentication.authenticate.mockRejectedValueOnce({ code: 'cancelled' });
			const { close } = renderLink();
			await approve();
			act(() => {
				jest.advanceTimersByTime(500);
			});
			expect(close).not.toHaveBeenCalled();
			expect(getPubkySigningSecret).not.toHaveBeenCalled();
			expect(auth).not.toHaveBeenCalled();
			await approve();
			expect(NativeModules.DeviceAuthentication.authenticate).toHaveBeenCalledTimes(2);
			expect(auth).toHaveBeenCalledTimes(1);
		});

		it('cannot approve a link superseded before the swipe reached native', async () => {
			jest.mocked(authLink.beginApproval).mockResolvedValueOnce(false);
			renderLink();
			await approve();
			expect(getPubkySigningSecret).not.toHaveBeenCalled();
			expect(auth).not.toHaveBeenCalled();
		});

		it('finishes a submitted approval after Back even when the result arrives in the background', async () => {
			const delivery = Promise.withResolvers<Awaited<ReturnType<typeof auth>>>();
			jest.mocked(auth).mockReturnValueOnce(delivery.promise);
			const { close, requestId } = renderLink();
			await approve();
			expect(auth).toHaveBeenCalledTimes(1);
			act(() => DeviceEventEmitter.emit('PubkyAuthLinkBack', requestId));
			act(() => changeState('background'));
			expect(screen.getByTestId('SheetBackdrop')).toBeDisabled();
			expect(close).not.toHaveBeenCalled();
			await act(async () => delivery.resolve(ok([])));
			expect(screen.getByText('auth.authorizedTitle')).toBeVisible();
			expect(republishHomeserver).not.toHaveBeenCalled();
			expect(publishPasskeyReadyHint).toHaveBeenCalledWith({ authUrl, isDeeplink: true });
			expect(syncAuthorizedGrantsAfterAuth).toHaveBeenCalledTimes(1);
			expect(authLink.endApproval).not.toHaveBeenCalled();
			expect(close).toHaveBeenCalledTimes(1);
		});

		it('accepts a successful capability approval that settles in the background on retry', async () => {
			const delivery = Promise.withResolvers<Awaited<ReturnType<typeof authWithCapabilities>>>();
			jest
				.mocked(authWithCapabilities)
				.mockResolvedValueOnce(err('Session expired'))
				.mockReturnValueOnce(delivery.promise);
			renderLink(undefined, [{ path: '/priv/chat/', permission: 'rwe' }]);
			await approve();
			expect(authWithCapabilities).toHaveBeenCalledTimes(2);
			await act(async () => {
				changeState('background');
				delivery.resolve(ok('success'));
			});
			expect(screen.getByText('auth.authorizedTitle')).toBeVisible();
			expect(syncAuthorizedGrantsAfterAuth).toHaveBeenCalledTimes(1);
			expect(authLink.endApproval).not.toHaveBeenCalled();
		});

		it('cancels before signing if the sheet goes to the background while reading the key', async () => {
			const key = Promise.withResolvers<Awaited<ReturnType<typeof getPubkySigningSecret>>>();
			jest.mocked(getPubkySigningSecret).mockReturnValueOnce(key.promise);
			renderLink();
			await approve();
			expect(getPubkySigningSecret).toHaveBeenCalledTimes(1);
			await act(async () => {
				changeState('background');
				key.resolve(ok('identity-secret'));
			});
			expect(auth).not.toHaveBeenCalled();
			expect(authLink.endApproval).toHaveBeenCalledWith('current');
		});

		it('still times out a submitted link if native delivery stalls in the background', async () => {
			const delivery = Promise.withResolvers<Awaited<ReturnType<typeof auth>>>();
			jest.mocked(auth).mockReturnValueOnce(delivery.promise);
			renderLink();
			await approve();
			await act(async () => {
				changeState('background');
				jest.advanceTimersByTime(20000);
			});
			expect(authLink.endApproval).toHaveBeenCalledWith('current');
			await act(async () => delivery.resolve(ok([])));
			expect(publishPasskeyReadyHint).not.toHaveBeenCalled();
			expect(syncAuthorizedGrantsAfterAuth).not.toHaveBeenCalled();
		});

		it('does not sign again after a pause interrupts delivery', async () => {
			const delivery = Promise.withResolvers<Awaited<ReturnType<typeof auth>>>();
			jest.mocked(auth).mockReturnValueOnce(delivery.promise);
			renderLink();
			await approve();
			await act(async () => {
				changeState('background');
				changeState('active');
				delivery.resolve(err('Not delivered'));
			});
			expect(auth).toHaveBeenCalledTimes(1);
			expect(signIn).not.toHaveBeenCalled();
			expect(authLink.endApproval).toHaveBeenCalledWith('current');
		});

		it('expires an unanswered link without closing any in-app sheet', () => {
			const { close } = renderLink();
			act(() => {
				jest.advanceTimersByTime(60000);
			});
			expect(close).toHaveBeenCalledTimes(1);
			expect(auth).not.toHaveBeenCalled();
			expect(hideSheet).not.toHaveBeenCalled();
		});

		it('cancels a pending device prompt when the link is dismissed', async () => {
			mockRequireDeviceAuth = true;
			const challenge = Promise.withResolvers<boolean>();
			NativeModules.DeviceAuthentication.authenticate.mockReturnValueOnce(challenge.promise);
			const { close } = renderLink();
			await approve();
			fireEvent.press(screen.getByTestId('SheetBackdrop'));
			await act(async () => challenge.resolve(true));
			expect(close).toHaveBeenCalledTimes(1);
			expect(NativeModules.DeviceAuthentication.cancel).toHaveBeenCalledTimes(1);
			expect(getPubkySigningSecret).not.toHaveBeenCalled();
			expect(auth).not.toHaveBeenCalled();
		});

		it('handles Back only for this link and returns through details to the picker', () => {
			const chooseAgain = jest.fn();
			const { requestId, close } = renderLink(chooseAgain);
			fireEvent.press(screen.getByTestId('ConfirmAuthShowDetailsButton'));
			act(() => DeviceEventEmitter.emit('PubkyAuthLinkBack', 'unrelated'));
			expect(screen.getByTestId('ConfirmAuthIdentityVerification')).toBeVisible();
			act(() => DeviceEventEmitter.emit('PubkyAuthLinkBack', requestId));
			expect(screen.getByTestId('ConfirmAuthShowDetailsButton')).toBeVisible();
			expect(chooseAgain).not.toHaveBeenCalled();
			act(() => DeviceEventEmitter.emit('PubkyAuthLinkBack', requestId));
			expect(chooseAgain).toHaveBeenCalledTimes(1);
			expect(close).not.toHaveBeenCalled();
			expect(mockGoBack).not.toHaveBeenCalled();
		});
	});

	const holderRequest = {
		kind: 'parent_grant',
		client_id: 'accounts.example',
		client_public_key: 'holder-public-key',
		ephemeral_public_key: 'approval-recipient',
		relay: 'https://relay.example/inbox',
		capabilities: [
			{ path: '/priv/', permission: 'rwe' },
			{ path: '/pub/', permission: 'rw' },
		],
	} satisfies PubkyAuthDetails;
	const parentUrl = 'pubkyauth://parent_grant?request=reviewed';
	const callbacks = { xSuccess: 'accounts://done', xError: 'accounts://error', xCancel: 'accounts://cancel' };
	const expectDuplicateRejected = async (): Promise<void> => {
		const duplicate = await performAuth({
			authUrl: parentUrl,
			pubky: 'test-pubky',
			dispatch: mockDispatch,
			approvedCapabilities: '/priv/:rw',
			isParentGrant: true,
		});
		expect(duplicate.isErr() && duplicate.error.message).toBe('auth.parentApprovalInProgress');
	};
	const delayDelivery = () => {
		const { promise, resolve } = Promise.withResolvers<Awaited<ReturnType<typeof authWithCapabilities>>>();
		jest.mocked(authWithCapabilities).mockReturnValueOnce(promise);
		return resolve;
	};

	it.each([false, true])(
		'reviews the holder and signs the exact parent selection (share keys=%s)',
		async shareKeys => {
			mountRequest(parentUrl, holderRequest);
			const holder = within(screen.getByTestId('ParentGrantHolder'));
			expect(holder.getByText(holderRequest.client_id)).toBeVisible();
			expect(holder.getByText(holderRequest.client_public_key)).toBeVisible();
			expect(screen.getByRole('switch', { checked: false })).toBeVisible();
			const keySharing = within(screen.getByTestId('ConfirmAuthKeySharingNotice'));
			expect(keySharing.getByText('auth.parentEncryption')).toBeVisible();
			expect(keySharing.getByText('/priv/')).toBeVisible();
			expect(keySharing.queryByText('/pub/')).toBeNull();
			if (shareKeys) fireEvent.press(screen.getByRole('switch'));
			expect(screen.getByText('auth.trustWarning')).toBeVisible();
			expect(screen.queryByText('auth.encryptionTrustWarning')).toBeNull();
			await approve();
			expect(authWithCapabilities).toHaveBeenCalledWith(
				parentUrl,
				'identity-secret',
				shareKeys ? '/priv/:rwe,/pub/:rw' : '/priv/:rw,/pub/:rw',
			);
			expect(auth).not.toHaveBeenCalled();
			expect(republishHomeserver).not.toHaveBeenCalled();
			expect(publishPasskeyReadyHint).not.toHaveBeenCalled();
			expect(syncAuthorizedGrantsAfterAuth).toHaveBeenCalledWith(
				expect.objectContaining({ isGrantAuth: false }),
			);
		},
	);

	it.each([1, 1.3])(
		'pins the key switch and scrolls the actions only at larger text sizes (font scale %s)',
		fontScale => {
			jest.spyOn(Dimensions, 'get').mockReturnValue({ ...Dimensions.get('window'), fontScale });
			mountRequest(parentUrl, holderRequest);
			const details = within(screen.getByTestId('ConfirmAuthDetailsScrollView'));
			expect(screen.getByRole('switch', { checked: false })).toBeVisible();
			expect(details.queryByRole('switch')).toBeNull();
			expect(details.getByText('auth.parentEncryption')).toBeVisible();
			expect(!!details.queryByTestId('ConfirmAuthAuthorizeButton')).toBe(fontScale > 1);
		},
	);

	it('separates the displayed holder and paths from instructions and signs the original request', async () => {
		const prefix = 'a'.repeat(230);
		const path = '/priv/a\u2066b/';
		mountRequest(parentUrl, {
			...holderRequest,
			client_id: `${prefix}\nid\u202e.example`,
			capabilities: [{ path, permission: 're' }],
		});

		const holder = within(screen.getByTestId('ParentGrantHolder'));
		expect(holder.getByText('auth.holderId')).toBeVisible();
		const id = holder.getByText(`${prefix}\\u{A}id\\u{202E}.example`);
		expect(id).toBeVisible();
		expect(id).toHaveProp('numberOfLines', 1);
		expect(id).toHaveProp('selectable', true);
		expect(holder.queryByText('auth.parentDelegation')).toBeNull();
		expect(screen.getByText('auth.parentDelegation')).toBeVisible();
		const keySharing = within(screen.getByTestId('ConfirmAuthKeySharingNotice'));
		expect(keySharing.getByText('auth.parentEncryption')).toBeVisible();
		expect(keySharing.getByText('/priv/a\\u{2066}b/')).toBeVisible();
		expect(screen.getByLabelText('/priv/a\\u{2066}b/: common.read')).toBeVisible();

		fireEvent.press(screen.getByRole('switch'));
		await approve();
		expect(authWithCapabilities).toHaveBeenCalledWith(parentUrl, 'identity-secret', `${path}:re`);
	});

	describe('the warning of write access to the files Ring manages a pubky with', () => {
		const warning = (): unknown => screen.queryByTestId('ConfirmAuthManagementFilesWarning');

		it('is there in the first render, in both views before the swipe, and not after the approval', async () => {
			renderRequest([{ path: '/priv/', permission: 'rw' }], undefined, undefined, undefined, true);
			// Nothing is awaited: the swipe is never there without it.
			expect(screen.getByRole('alert')).toHaveTextContent('auth.managementFilesWarning');
			expect(screen.getByRole('alert').props.accessibilityLiveRegion).toBe('polite');
			fireEvent.press(screen.getByTestId('ConfirmAuthShowDetailsButton'));
			const details = within(screen.getByTestId('ConfirmAuthDetailsScrollView'));
			expect(details.getByText('auth.managementFilesWarning')).toBeVisible();
			await approve();
			expect(screen.getByTestId('ConfirmAuthSuccessButton')).toBeVisible();
			expect(warning()).toBeNull();
		});

		it('is not there for a request without it', () => {
			renderRequest([{ path: '/pub/', permission: 'rw' }]);
			expect(warning()).toBeNull();
		});
	});

	describe('Paykit enrollment through Pubky Dispatch', () => {
		const dispatchUrl =
			'pubkyauth://signin_grant?caps=%2Fpub%2Fapp%2F%3Arw&relay=https%3A%2F%2Frelay.example.com%2Finbox&cid=to.bitkit&cpk=client-pubky&secret=s&x-pubky-dispatch-claim=pubky-dispatch.v1.approval&x-pubky-dispatch-request=e30';
		const dispatchDetails: PubkyAuthDetails = {
			kind: 'signin_grant',
			client_id: 'to.bitkit',
			relay: 'https://relay.example.com/inbox',
			approval_format: 'signed_approval_v1',
			ephemeral_public_key: 'ephemeral-key',
			capabilities: [{ path: '/pub/app/', permission: 'rw' }],
		};

		it('shows what the app asks for and approves through Dispatch', async () => {
			jest.mocked(reviewDispatchEnrollment).mockResolvedValue(
				ok({
					request: 'ab',
					identity: 'pubky',
					appId: 'app',
					clientId: 'to.bitkit',
					scopes: ['paykit_pay'],
					permissions: ['pay'],
					keyedScopes: [],
					grantPaths: [],
					capabilities: '/pub/app/:rw',
					dispatchOrigin: 'https://dispatch.example',
					enrolled: false,
					renews: false,
					renewsCertificate: null,
					approvalSent: false,
				}),
			);
			jest.mocked(approveDispatchEnrollment).mockResolvedValue(ok('success'));
			mountRequest(dispatchUrl, dispatchDetails);
			await act(async () => undefined);

			expect(reviewDispatchEnrollment).toHaveBeenCalledWith(dispatchUrl, 'test-pubky');
			const scopes = within(screen.getByTestId('DispatchEnrollmentScopes'));
			expect(scopes.getByText(/auth\.dispatchScopes\.paykit_pay/)).toBeVisible();
			// A screen reader reads the texts in this order. "Permissions" is the heading of the folders only.
			expect(scopes.getAllByText(/./).map(text => text.props.children)).toEqual([
				'auth.dispatchPermissions',
				'auth.dispatchScopes.paykit_pay',
			]);
			expect(screen.getAllByText('auth.permissions')).toHaveLength(1);
			const app = within(screen.getByTestId('DispatchEnrollmentApp'));
			expect(app.getByText('grants.appId')).toBeVisible();
			expect(app.getByText('to.bitkit')).toBeVisible();
			const server = within(screen.getByTestId('DispatchEnrollmentServer'));
			expect(server.getByText('https://dispatch.example')).toBeVisible();
			expect(server.getByText('auth.dispatchFirstEnrollment')).toBeVisible();

			await approve();
			expect(approveDispatchEnrollment).toHaveBeenCalledWith(
				dispatchUrl,
				'test-pubky',
				'identity-secret',
				{ dir: '/d', key: 'k' },
				expect.objectContaining({ renews: false, dispatchOrigin: 'https://dispatch.example' }),
			);
			expect(auth).not.toHaveBeenCalled();
			expect(authWithCapabilities).not.toHaveBeenCalled();
		});

		const reviewed = (
			keyedScopes: string[] = [],
			renews = false,
			scopes = ['paykit_contacts'],
			approvalSent = false,
		) =>
			jest.mocked(reviewDispatchEnrollment).mockResolvedValue(
				ok({
					request: 'ab',
					identity: 'pubky',
					appId: 'app',
					clientId: 'to.bitkit',
					scopes,
					permissions: [],
					keyedScopes,
					grantPaths: [],
					capabilities: '/pub/app/:rw',
					dispatchOrigin: 'https://dispatch.example',
					enrolled: true,
					renews,
					renewsCertificate: renews ? 'cd' : null,
					approvalSent,
				}),
			);

		it.each([
			['paykit_request:k3f9mq7x2bta8hnc', 'auth.dispatchScopes.paykit_request_shop'],
			['paykit_request', 'auth.dispatchScopes.paykit_request'],
			['paykit_settlements:k3f9mq7x2bta8hnc', 'paykit_settlements:k3f9mq7x2bta8hnc'],
			['paykit_request:a:b', 'paykit_request:a:b'],
		])('tells a right for one shop from one for every shop (%s)', async (scope, text) => {
			const shopUrl = `${dispatchUrl}&x-bitkit-claim=watch-only-account-v1`;
			reviewed([], false, [scope, 'paykit_contacts']);
			jest.mocked(approveDispatchEnrollment).mockResolvedValue(ok('success'));
			mountRequest(shopUrl, dispatchDetails);
			await act(async () => undefined);
			const scopes = within(screen.getByTestId('DispatchEnrollmentScopes'));
			expect(scopes.getByText(text)).toBeVisible();
			expect(scopes.getByText('auth.dispatchScopes.paykit_contacts')).toBeVisible();
			await approve();
			expect(jest.mocked(approveDispatchEnrollment).mock.calls[0][0]).toBe(shopUrl);
		});

		it('goes back to the app at once when its request was approved already', async () => {
			reviewed([], false, undefined, true);
			mountRequest(dispatchUrl, dispatchDetails, callbacks);
			await act(async () => undefined);
			expect(openXSuccess).toHaveBeenCalledTimes(1);
			expect(openXSuccess).toHaveBeenCalledWith(callbacks);
			expect(hideSheet).toHaveBeenCalledWith('auth');
			expect(screen.queryByTestId('DispatchEnrollmentScopes')).toBeNull();
			expect(getPubkySigningSecret).not.toHaveBeenCalled();
			expect(approveDispatchEnrollment).not.toHaveBeenCalled();

			act(() => mockDismissSheet?.());
			await act(async () => jest.advanceTimersByTime(61000));
			expect(openXSuccess).toHaveBeenCalledTimes(1);
			expect(openXCancel).not.toHaveBeenCalled();
			expect(openXError).not.toHaveBeenCalled();
		});

		it('has what the runs say wait from before the sheet closes until the app is opened', async () => {
			reviewed();
			jest.mocked(approveDispatchEnrollment).mockResolvedValueOnce(ok('success'));
			mountRequest(dispatchUrl, dispatchDetails, callbacks);
			await act(async () => undefined);
			await approve();
			const steps = [resumeDispatch, holdWhileLeaving, sleep, hideSheet, openXSuccess];
			const order = steps.map(step => jest.mocked(step).mock.invocationCallOrder.at(-1) ?? 0);
			expect(order).toEqual([...order].sort((a, b) => a - b));
			expect(resumeDispatch).toHaveBeenCalledTimes(1);
			expect(holdWhileLeaving).toHaveBeenCalledTimes(1);
		});

		it('shows a request from a QR code that was approved already as authorized', async () => {
			reviewed([], false, undefined, true);
			mountRequest(dispatchUrl, dispatchDetails);
			await act(async () => undefined);
			expect(screen.getByTestId('ConfirmAuthSuccessButton')).toBeVisible();
			expect(openXSuccess).not.toHaveBeenCalled();
			expect(hideSheet).not.toHaveBeenCalled();
			expect(approveDispatchEnrollment).not.toHaveBeenCalled();
		});

		it('leaves a request that was canceled while Ring looked it up', async () => {
			const { promise, resolve } = Promise.withResolvers<Awaited<ReturnType<typeof reviewDispatchEnrollment>>>();
			jest.mocked(reviewDispatchEnrollment).mockReturnValueOnce(promise);
			mountRequest(dispatchUrl, dispatchDetails, callbacks);
			act(() => mockDismissSheet?.());
			expect(openXCancel).toHaveBeenCalledTimes(1);
			await act(async () => resolve(ok({ approvalSent: true } as DispatchEnrollmentReview)));
			expect(openXSuccess).not.toHaveBeenCalled();
		});

		it('says when approving renews the app\'s Paykit access', async () => {
			reviewed([], true);
			mountRequest(dispatchUrl, dispatchDetails);
			await act(async () => undefined);
			expect(screen.getByText('auth.dispatchRenews')).toBeVisible();
		});

		it('says when the app also gets Paykit data keys', async () => {
			reviewed(['paykit_contacts']);
			mountRequest(dispatchUrl, dispatchDetails);
			await act(async () => undefined);
			expect(screen.getByText('auth.dispatchKeys')).toBeVisible();
		});

		it('refuses a request that also asks for encrypted data, with no switch to change it', async () => {
			reviewed();
			mountRequest(dispatchUrl, {
				...dispatchDetails,
				capabilities: [...dispatchDetails.capabilities!, { path: '/pub/app/', permission: 'e' }],
			});
			await act(async () => undefined);
			expect(screen.getByText('auth.dispatchRefused.any')).toBeVisible();
			expect(screen.queryByRole('switch')).toBeNull();
			await approve();
			expect(approveDispatchEnrollment).not.toHaveBeenCalled();
		});

		it.each([
			{ from: 'an app', xCallback: callbacks },
			{ from: 'a QR code', xCallback: undefined },
		])('can be left with Back while an approval asked by $from is sent, and tells the result', async ({ xCallback }) => {
			reviewed();
			const { promise, resolve } = Promise.withResolvers<Awaited<ReturnType<typeof approveDispatchEnrollment>>>();
			jest.mocked(approveDispatchEnrollment).mockReturnValueOnce(promise);
			mountRequest(dispatchUrl, dispatchDetails, xCallback);
			await act(async () => undefined);
			await approve();
			expect(screen.getByText('common.staysRunning')).toBeVisible();
			fireEvent.press(screen.getByTestId('auth-back-button'));
			expect(hideSheet).toHaveBeenCalledWith('auth');
			expect(openXCancel).not.toHaveBeenCalled();
			await act(async () => resolve(ok('success')));
			expect(openXSuccess).toHaveBeenCalledTimes(xCallback ? 1 : 0);
			expect(showToast).toHaveBeenCalledTimes(xCallback ? 0 : 1);
			expect(openXError).not.toHaveBeenCalled();
		});

		it('waits for the native approval through backgrounding and both deadlines', async () => {
			reviewed();
			const addListener = jest.spyOn(AppState, 'addEventListener');
			const { promise, resolve } = Promise.withResolvers<Awaited<ReturnType<typeof approveDispatchEnrollment>>>();
			jest.mocked(approveDispatchEnrollment).mockReturnValueOnce(promise);
			mountRequest(dispatchUrl, dispatchDetails, callbacks);
			await act(async () => undefined);
			await approve();
			expect(screen.getByText('auth.parentSending')).toBeVisible();
			const background = addListener.mock.calls.find(([event]) => event === 'change')![1];
			await act(async () => {
				background('background');
				jest.advanceTimersByTime(61000);
			});
			await approve();
			expect(approveDispatchEnrollment).toHaveBeenCalledTimes(1);
			expect(openXCancel).not.toHaveBeenCalled();
			expect(openXError).not.toHaveBeenCalled();
			await act(async () => resolve(ok('success')));
			expect(openXSuccess).toHaveBeenCalledTimes(1);
			expect(openXSuccess).toHaveBeenCalledWith(callbacks);
		});

		describe('for an identity another app manages', () => {
			const { reviewDispatchEnrollment: actualReview, resumeDispatch: actualResume } =
				jest.requireActual<typeof import('../src/utils/dispatch')>('../src/utils/dispatch.ts');
			const refusal = 'auth.dispatchRefused.managed-by-app';
			beforeEach(() => {
				jest.mocked(getPubkyDataFromStore).mockReturnValue({ ...defaultPubkyState, sourceApp: 'to.bitkit' });
				jest.mocked(reviewDispatchEnrollment).mockImplementation(actualReview);
				jest.mocked(resumeDispatch).mockImplementation(actualResume);
			});

			it('refuses before anything is unlocked, saved or sent, and tells the app why', async () => {
				mountRequest(dispatchUrl, dispatchDetails, callbacks);
				await act(async () => undefined);
				expect(screen.getByText(refusal)).toBeVisible();
				await approve();
				expect(NativeModules.SharedPubky.getExternalSecret).not.toHaveBeenCalled();
				expect(openDispatchStore).not.toHaveBeenCalled();
				expect(approveDispatchEnrollment).not.toHaveBeenCalled();
				expect(authWithCapabilities).not.toHaveBeenCalled();

				act(() => mockDismissSheet?.());
				expect(openXError).toHaveBeenCalledWith(callbacks, 'dispatch-refused/managed-by-app', refusal);
				expect(openXCancel).not.toHaveBeenCalled();
			});

			it('stops an approval already reviewed', async () => {
				const res = await performAuth({
					pubky: 'test-pubky',
					authUrl: dispatchUrl,
					dispatch: jest.fn(),
					dispatchEnrollment: {} as DispatchEnrollmentReview,
				});
				expect(res.isErr() && res.error.message).toBe(refusal);
				expect(NativeModules.SharedPubky.getExternalSecret).not.toHaveBeenCalled();
				expect(approveDispatchEnrollment).not.toHaveBeenCalled();
			});

			it('still signs in to other apps, and resumes no enrollment', async () => {
				NativeModules.SharedPubky.getExternalSecret.mockResolvedValueOnce('a'.repeat(64));
				jest.mocked(getPublicKeyFromSecretKey).mockResolvedValueOnce(ok({ public_key: 'test-pubky', uri: '' }));
				renderRequest([{ path: '/pub/app/', permission: 'rw' }]);
				await approve();
				expect(screen.getByTestId('ConfirmAuthSuccessButton')).toBeVisible();
				expect(resumeDispatch).toHaveBeenCalledWith('test-pubky', 'a'.repeat(64));
				expect(dispatchResume).not.toHaveBeenCalled();
			});
		});

		it('starts the network deadline only once the signer is free', async () => {
			reviewed();
			const turn = Promise.withResolvers<void>();
			jest.mocked(dispatchTurn).mockReturnValueOnce(turn.promise);
			jest.mocked(openDispatchStore).mockClear();
			jest.mocked(approveDispatchEnrollment).mockResolvedValue(ok('success'));
			mountRequest(dispatchUrl, dispatchDetails, callbacks);
			await act(async () => undefined);
			await approve();
			await act(async () => {
				jest.advanceTimersByTime(25000);
			});
			expect(openDispatchStore).not.toHaveBeenCalled();
			await act(async () => turn.resolve());
			expect(openXError).not.toHaveBeenCalled();
			expect(approveDispatchEnrollment).toHaveBeenCalledTimes(1);
		});

		it('starts it anew behind a run that began after the unlock', async () => {
			reviewed();
			const run = Promise.withResolvers<void>();
			let running = false;
			// As `openDispatchStore` does, when it has a signer to restore.
			jest.mocked(openDispatchStore).mockImplementationOnce(async () => {
				if (running) await run.promise;
				return ok({ dir: '/dispatch', key: 'key' });
			});
			jest.mocked(dispatchTurn).mockImplementation(async () => {
				if (running) await run.promise;
			});
			jest.mocked(getPubkySigningSecret).mockImplementationOnce(async () => {
				running = true;
				return ok('a'.repeat(64));
			});
			jest.mocked(approveDispatchEnrollment).mockResolvedValue(ok('success'));
			mountRequest(dispatchUrl, dispatchDetails, callbacks);
			await act(async () => undefined);
			await approve();
			await act(async () => jest.advanceTimersByTime(25000));
			await act(async () => {
				running = false;
				run.resolve();
			});
			jest.mocked(dispatchTurn).mockReset();
			expect(openXError).not.toHaveBeenCalled();
			expect(approveDispatchEnrollment).toHaveBeenCalledTimes(1);
		});

		it('starts it anew behind a run that began while the signer was looked up', async () => {
			reviewed();
			const run = Promise.withResolvers<void>();
			jest.mocked(openDispatchStore).mockImplementationOnce(async (_pubky, _secretKey, waitForSigner) => {
				jest.mocked(dispatchTurn).mockReturnValueOnce(run.promise);
				await waitForSigner!();
				return ok({ dir: '/dispatch', key: 'key' });
			});
			jest.mocked(approveDispatchEnrollment).mockResolvedValue(ok('success'));
			mountRequest(dispatchUrl, dispatchDetails, callbacks);
			await act(async () => undefined);
			await approve();
			await act(async () => jest.advanceTimersByTime(25000));
			await act(async () => run.resolve());
			jest.mocked(dispatchTurn).mockReset();
			expect(openXError).not.toHaveBeenCalled();
			expect(approveDispatchEnrollment).toHaveBeenCalledTimes(1);
		});

		describe('once a run that began before it is over', () => {
			const runEnds = (): Promise<void> =>
				act(async () => jest.mocked(watchDispatchTurns).mock.calls.forEach(([, onFree]) => onFree()));
			const show = async (): Promise<DispatchEnrollmentReview> => {
				reviewed([], true);
				const now = await reviewDispatchEnrollment(dispatchUrl, 'test-pubky');
				if (now.isErr()) throw now.error;
				jest
					.mocked(reviewDispatchEnrollment)
					.mockResolvedValueOnce(ok({ ...now.value, renewsCertificate: 'before' }));
				jest.mocked(watchDispatchTurns).mockClear();
				jest.mocked(approveDispatchEnrollment).mockResolvedValue(ok('success'));
				mountRequest(dispatchUrl, dispatchDetails, callbacks);
				await act(async () => undefined);
				expect(jest.mocked(watchDispatchTurns).mock.calls[0][0]).toBe('test-pubky');
				return now.value;
			};

			it('has the user confirm the certificate which the run left', async () => {
				const now = await show();
				await runEnds();
				await approve();
				expect(jest.mocked(approveDispatchEnrollment).mock.calls.map(call => call[4])).toEqual([now]);
				expect(openXSuccess).toHaveBeenCalledTimes(1);
			});

			it('takes a new swipe when the request changed under one', async () => {
				const now = await show();
				const button = 'ConfirmAuthAuthorizeButton';
				fireEvent(screen.getByTestId(button), 'pressIn');
				const moved = { ...now, dispatchOrigin: 'https://moved.example' };
				jest.mocked(reviewDispatchEnrollment).mockImplementation(async () => ok({ ...moved }));
				await runEnds();
				expect(screen.getByText('https://moved.example')).toBeVisible();
				await act(async () => fireEvent(screen.getByTestId(button), 'pressOut'));
				expect(approveDispatchEnrollment).not.toHaveBeenCalled();

				// One that is still the same leaves the swipe alone.
				fireEvent(screen.getByTestId(button), 'pressIn');
				await runEnds();
				await act(async () => fireEvent(screen.getByTestId(button), 'pressOut'));
				expect(jest.mocked(approveDispatchEnrollment).mock.calls.map(call => call[4])).toEqual([moved]);
			});

			it.each(['shows an old certificate', 'fails'])(
				'keeps the newest review when an older one that %s ends after it',
				async late => {
					const now = await show();
					const older = Promise.withResolvers<Awaited<ReturnType<typeof reviewDispatchEnrollment>>>();
					jest.mocked(reviewDispatchEnrollment).mockReturnValueOnce(older.promise);
					await runEnds();
					await runEnds();
					await act(async () =>
						older.resolve(late === 'fails' ? err(new Error('late')) : ok({ ...now, renewsCertificate: 'before' })),
					);
					expect(screen.queryByText('late')).toBeNull();
					await approve();
					expect(jest.mocked(approveDispatchEnrollment).mock.calls.map(call => call[4])).toEqual([now]);
				},
			);

			it.each(['run', 'review'])('shows what it left when the %s ended behind a cancelled unlock', async ended => {
				const now = await show();
				mockRequireDeviceAuth = true;
				const unlock = Promise.withResolvers<boolean>();
				NativeModules.DeviceAuthentication.authenticate.mockReturnValueOnce(unlock.promise);
				const review = Promise.withResolvers<Awaited<ReturnType<typeof reviewDispatchEnrollment>>>();
				if (ended === 'review') {
					jest.mocked(reviewDispatchEnrollment).mockReturnValueOnce(review.promise);
					await runEnds();
				}
				await approve();
				if (ended === 'review') await act(async () => review.resolve(ok(now)));
				else await runEnds();
				await act(async () => unlock.reject({ code: 'cancelled' }));
				expect(approveDispatchEnrollment).not.toHaveBeenCalled();
				await approve();
				expect(jest.mocked(approveDispatchEnrollment).mock.calls.map(call => call[4])).toEqual([now]);
			});

			it('checks no further when a review from before a cancelled unlock ends after the next one', async () => {
				const now = await show();
				mockRequireDeviceAuth = true;
				const unlock = Promise.withResolvers<boolean>();
				NativeModules.DeviceAuthentication.authenticate.mockReturnValueOnce(unlock.promise);
				const older = Promise.withResolvers<Awaited<ReturnType<typeof reviewDispatchEnrollment>>>();
				jest.mocked(reviewDispatchEnrollment).mockReturnValueOnce(older.promise);
				await runEnds();
				await approve();
				await runEnds();
				await act(async () => unlock.reject({ code: 'cancelled' }));
				await act(async () => older.resolve(ok(now)));

				jest.mocked(reviewDispatchEnrollment).mockClear();
				NativeModules.DeviceAuthentication.authenticate.mockRejectedValueOnce({ code: 'cancelled' });
				await approve();
				expect(NativeModules.DeviceAuthentication.authenticate).toHaveBeenCalledTimes(2);
				expect(reviewDispatchEnrollment).not.toHaveBeenCalled();
			});

			it('never shows an earlier refusal again while it checks the request', async () => {
				await show();
				jest.mocked(reviewDispatchEnrollment).mockResolvedValueOnce(err(new Error('not readable')));
				await runEnds();
				expect(screen.getByText('not readable')).toBeVisible();
				await runEnds();
				expect(screen.queryByText('not readable')).toBeNull();

				jest
					.mocked(approveDispatchEnrollment)
					.mockResolvedValueOnce(err(new DispatchError('dispatch-refused/request', 'auth.dispatchRefused.any')));
				jest.mocked(reviewDispatchEnrollment).mockReturnValueOnce(new Promise(() => undefined));
				await approve();
				expect(screen.getByText('auth.dispatchChecking')).toBeVisible();
				expect(screen.queryByText('not readable')).toBeNull();
			});

			it('says why the request can no longer be approved', async () => {
				await show();
				const other = new DispatchError('dispatch-refused/other-signer', 'auth.dispatchRefused.other-signer');
				jest.mocked(reviewDispatchEnrollment).mockResolvedValueOnce(err(other));
				await runEnds();
				expect(screen.getByText(other.message)).toBeVisible();
				await approve();
				expect(approveDispatchEnrollment).not.toHaveBeenCalled();

				// The next one lets it through again, so closing it is no refusal.
				await runEnds();
				expect(screen.queryByText(other.message)).toBeNull();
				act(() => mockDismissSheet?.());
				expect(openXError).not.toHaveBeenCalled();
				expect(openXCancel).toHaveBeenCalledTimes(1);
			});

			it('leaves an approval under way, and a closed sheet, alone', async () => {
				await show();
				const approval = Promise.withResolvers<Awaited<ReturnType<typeof approveDispatchEnrollment>>>();
				jest.mocked(approveDispatchEnrollment).mockReturnValueOnce(approval.promise);
				await approve();
				jest.mocked(reviewDispatchEnrollment).mockClear();
				await runEnds();
				await act(async () => approval.resolve(ok('success')));
				await runEnds();
				expect(reviewDispatchEnrollment).not.toHaveBeenCalled();
				screen.unmount();
				expect(jest.mocked(watchDispatchTurns).mock.results[0].value).toHaveBeenCalledTimes(1);
			});
		});

		it.each([
			['approved', undefined, 'request'],
			['approved', callbacks, 'request'],
			// The pubky's Dispatch is another than the one the review showed.
			['approved', callbacks, 'origin'],
			['closed', callbacks, 'request'],
			['no longer valid', callbacks, 'request'],
		])('shows the request again after a refusal, and answers once it is %s', async (end, xCallback, refused) => {
			reviewed([], true);
			const shown = await reviewDispatchEnrollment(dispatchUrl, 'test-pubky');
			if (shown.isErr()) throw shown.error;
			// The signer renewed the app's certificate while the sheet was open.
			jest.mocked(reviewDispatchEnrollment).mockResolvedValueOnce(ok({ ...shown.value, renewsCertificate: 'before' }));
			const expired = new DispatchError('dispatch-refused/expired', 'auth.dispatchRefused.expired');
			if (end === 'no longer valid') jest.mocked(reviewDispatchEnrollment).mockResolvedValueOnce(err(expired));
			jest
				.mocked(approveDispatchEnrollment)
				.mockResolvedValue(ok('success'))
				.mockResolvedValueOnce(err(new DispatchError(`dispatch-refused/${refused}`, 'auth.dispatchRefused.any')));
			mountRequest(dispatchUrl, dispatchDetails, xCallback);
			await act(async () => undefined);
			await approve();
			expect(openXError).not.toHaveBeenCalled();
			if (end === 'approved') {
				await approve();
				expect(jest.mocked(approveDispatchEnrollment).mock.calls.map(call => call[4].renewsCertificate)).toEqual([
					'before',
					'cd',
				]);
			} else {
				act(() => mockDismissSheet?.());
			}
			expect(openXSuccess).toHaveBeenCalledTimes(xCallback && end === 'approved' ? 1 : 0);
			expect(openXCancel).toHaveBeenCalledTimes(end === 'closed' ? 1 : 0);
			expect(openXError).toHaveBeenCalledTimes(end === 'no longer valid' ? 1 : 0);
			if (end === 'no longer valid') expect(openXError).toHaveBeenCalledWith(callbacks, expired.code, expired.message);
		});

		it.each(['the approval', 'an approval that ends after the sheet was closed', 'the review'])(
			'never names another connected app to the one that asks: refused by %s',
			async refusedBy => {
				const code = 'dispatch-refused/label-taken';
				const refusal = err<never>(new DispatchError(code, 'taken by other.example', 'taken'));
				const answer = Promise.withResolvers<Awaited<ReturnType<typeof approveDispatchEnrollment>>>();
				reviewed();
				if (refusedBy === 'the review') jest.mocked(reviewDispatchEnrollment).mockResolvedValue(refusal);
				else jest.mocked(approveDispatchEnrollment).mockReturnValueOnce(answer.promise);
				mountRequest(dispatchUrl, dispatchDetails, callbacks);
				await act(async () => undefined);
				if (refusedBy === 'the review') expect(screen.getByText('taken by other.example')).toBeVisible();
				else await approve();
				if (refusedBy !== 'the approval') act(() => mockDismissSheet?.());
				await act(async () => answer.resolve(refusal));
				if (refusedBy === 'the approval') {
					expect(screen.getByText('taken by other.example')).toBeVisible();
					act(() => mockDismissSheet?.());
				}
				expect(jest.mocked(openXError).mock.calls).toEqual([[callbacks, code, 'taken']]);
			},
		);

		it('leaves an identity Bitkit enrolled to Bitkit when its phrase was imported here', async () => {
			// Imported, the key is Ring's own: only the Dispatch account shows that Bitkit signs for it.
			const refused = 'auth.dispatchRefused.first-account-present';
			reviewed();
			jest.mocked(approveDispatchEnrollment).mockResolvedValue(
				err(new DispatchError('dispatch-refused/first-account-present', refused)),
			);
			mountRequest(dispatchUrl, dispatchDetails, callbacks);
			await act(async () => undefined);
			await approve();
			act(() => mockDismissSheet?.());
			expect(openXError).toHaveBeenCalledWith(callbacks, 'dispatch-refused/first-account-present', refused);
			expect(approveDispatchEnrollment).toHaveBeenCalledTimes(1);
			expect(auth).not.toHaveBeenCalled();
			expect(authWithCapabilities).not.toHaveBeenCalled();
		});

		it.each([
			{ outcome: 'success', failed: 'auth.dispatchReturnFailed' },
			{ outcome: 'cancel', failed: 'auth.dispatchCancelFailed' },
		])('says so when the app cannot be opened after a $outcome', async ({ outcome, failed }) => {
			reviewed();
			jest.mocked(approveDispatchEnrollment).mockResolvedValue(ok('success'));
			jest.mocked(openXSuccess).mockResolvedValueOnce(false);
			jest.mocked(openXCancel).mockResolvedValueOnce(false);
			mountRequest(dispatchUrl, dispatchDetails, callbacks);
			await act(async () => undefined);
			if (outcome === 'success') await approve();
			else await act(async () => mockDismissSheet?.());
			expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ description: failed }));
		});

		it.each([
			{ when: 'the approval failed', shown: 'auth.dispatchReturnFailed expired' },
			{ when: 'it failed after the sheet was closed', shown: 'auth.dispatchReturnFailed expired' },
			// The sheet has said why.
			{ when: 'a refused request was closed', shown: 'auth.dispatchReturnFailed' },
		])('says so when the app cannot be told that $when', async ({ when, shown }) => {
			const refusal = err<never>(new DispatchError('dispatch-refused/expired', 'expired'));
			const answer = Promise.withResolvers<Awaited<ReturnType<typeof approveDispatchEnrollment>>>();
			reviewed();
			if (when === 'a refused request was closed') jest.mocked(reviewDispatchEnrollment).mockResolvedValue(refusal);
			else jest.mocked(approveDispatchEnrollment).mockReturnValueOnce(answer.promise);
			jest.mocked(openXError).mockResolvedValueOnce(false);
			mountRequest(dispatchUrl, dispatchDetails, callbacks);
			await act(async () => undefined);
			if (when !== 'a refused request was closed') await approve();
			if (when !== 'the approval failed') await act(async () => mockDismissSheet?.());
			await act(async () => answer.resolve(refusal));
			expect(openXError).toHaveBeenCalledTimes(1);
			expect(showToast).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'error', description: shown }));
		});

		const longRefusals = ['other-signer', 'first-account-present', 'first-enrollment-changed', 'label-taken', 'account-lost'];

		describe.each(longRefusals)('refused with a text that names what to tap in Ring: %s', reason => {
			const code = `dispatch-refused/${reason}`;
			const message = { type: 'error', title: 'common.error', description: 'why', durationMs: 8000 };
			const signerIsFree = (): void => jest.mocked(watchDispatchTurns).mock.calls.forEach(([, onFree]) => onFree());
			const refuse = async (xCallback?: XCallbackParams): Promise<void> => {
				reviewed();
				jest.mocked(approveDispatchEnrollment).mockImplementationOnce(async () => {
					signerIsFree();
					return err(new DispatchError(code, 'why'));
				});
				mountRequest(dispatchUrl, dispatchDetails, xCallback);
				await act(async () => undefined);
				await approve();
			};

			it('shows it until the user closes the sheet, and tells the app then', async () => {
				await refuse(callbacks);
				expect(screen.getByText('why')).toBeVisible();
				expect(openXError).not.toHaveBeenCalled();
				expect(jest.mocked(showToast).mock.calls).toEqual([[message]]);
				// Neither a run that ends nor another swipe takes it away.
				await act(async () => signerIsFree());
				await approve();
				expect(screen.getByText('why')).toBeVisible();
				expect(reviewDispatchEnrollment).toHaveBeenCalledTimes(1);
				expect(approveDispatchEnrollment).toHaveBeenCalledTimes(1);

				act(() => mockDismissSheet?.());
				expect(jest.mocked(openXError).mock.calls).toEqual([[callbacks, code, 'why']]);
				expect(openXCancel).not.toHaveBeenCalled();
			});

			it('tells the app by itself when the user does nothing', async () => {
				await refuse(callbacks);
				await act(async () => jest.advanceTimersByTime(59000));
				expect(openXError).not.toHaveBeenCalled();
				await act(async () => jest.advanceTimersByTime(2000));
				expect(hideSheet).toHaveBeenCalledWith('auth');
				expect(jest.mocked(openXError).mock.calls).toEqual([[callbacks, code, 'why']]);
			});

			it('leaves the whole time to read it when the request was open for a while', async () => {
				reviewed();
				jest.mocked(openDispatchStore).mockResolvedValueOnce(err(new DispatchError(code, 'why')));
				mountRequest(dispatchUrl, dispatchDetails, callbacks);
				await act(async () => jest.advanceTimersByTime(50000));
				const countdown = screen.getByTestId('AuthHeaderProgress');
				await approve();
				expect(screen.getByTestId('AuthHeaderProgress')).not.toBe(countdown);
				await act(async () => jest.advanceTimersByTime(59000));
				expect(screen.getByText('why')).toBeVisible();
				expect(openXError).not.toHaveBeenCalled();
				await act(async () => jest.advanceTimersByTime(2000));
				expect(jest.mocked(openXError).mock.calls).toEqual([[callbacks, code, 'why']]);
			});

			it('shows only the message when no app waits, and keeps the request open', async () => {
				await refuse();
				expect(jest.mocked(showToast).mock.calls).toEqual([[message]]);
				expect(screen.queryByText('why')).toBeNull();
				jest.mocked(approveDispatchEnrollment).mockResolvedValueOnce(ok('success'));
				await approve();
				expect(screen.getByTestId('ConfirmAuthSuccessButton')).toBeVisible();
			});
		});

		it('tells the app of any other refusal at once', async () => {
			reviewed();
			jest
				.mocked(approveDispatchEnrollment)
				.mockResolvedValueOnce(err(new DispatchError('dispatch-refused/expired', 'why')));
			mountRequest(dispatchUrl, dispatchDetails, callbacks);
			await act(async () => undefined);
			await approve();
			expect(jest.mocked(showToast).mock.calls).toEqual([[{ type: 'error', title: 'common.error', description: 'why' }]]);
			expect(jest.mocked(openXError).mock.calls).toEqual([[callbacks, 'dispatch-refused/expired', 'why']]);
		});

		it.each([
			['other-signer', { durationMs: 8000 }],
			['expired', {}],
		])('has the message that the app cannot be told stay as long as the reason needs: %s', async (reason, time) => {
			const answer = Promise.withResolvers<Awaited<ReturnType<typeof approveDispatchEnrollment>>>();
			reviewed();
			jest.mocked(approveDispatchEnrollment).mockReturnValueOnce(answer.promise);
			jest.mocked(openXError).mockResolvedValueOnce(false);
			mountRequest(dispatchUrl, dispatchDetails, callbacks);
			await act(async () => undefined);
			await approve();
			await act(async () => mockDismissSheet?.());
			await act(async () => answer.resolve(err(new DispatchError(`dispatch-refused/${reason}`, 'why'))));
			expect(jest.mocked(showToast).mock.calls).toEqual([
				[{ type: 'error', title: 'common.error', description: 'auth.dispatchReturnFailed why', ...time }],
			]);
		});

		it('has a long message stay longer also once the sheet was closed', async () => {
			const answer = Promise.withResolvers<Awaited<ReturnType<typeof approveDispatchEnrollment>>>();
			reviewed();
			jest.mocked(approveDispatchEnrollment).mockReturnValueOnce(answer.promise);
			mountRequest(dispatchUrl, dispatchDetails);
			await act(async () => undefined);
			await approve();
			await act(async () => mockDismissSheet?.());
			await act(async () => answer.resolve(err(new DispatchError('dispatch-refused/other-signer', 'why'))));
			expect(jest.mocked(showToast).mock.calls).toEqual([
				[{ type: 'error', title: 'auth.parentDeliveryFailed', description: 'why', durationMs: 8000 }],
			]);
		});

		it.each<[string, boolean, XCallbackParams | undefined, number]>([
			['the approval', false, callbacks, 1],
			['the approval', true, undefined, 1],
			// Only the app hears why.
			['the approval', true, callbacks, 0],
			['the restore before it', false, callbacks, 1],
			['the restore before it', true, undefined, 0],
		])('notes why %s failed only when it shows that (closed: %s)', async (step, isClosed, xCallback, noted) => {
			const refusal = new DispatchError('dispatch-refused/update-required', 'update Ring');
			const answer = Promise.withResolvers<Result<never>>();
			reviewed();
			if (step === 'the approval') jest.mocked(approveDispatchEnrollment).mockReturnValueOnce(answer.promise);
			else jest.mocked(openDispatchStore).mockReturnValueOnce(answer.promise);
			mountRequest(dispatchUrl, dispatchDetails, xCallback);
			await act(async () => undefined);
			await approve();
			if (isClosed) await act(async () => mockDismissSheet?.());
			await act(async () => answer.resolve(err(refusal)));
			expect(jest.mocked(noteOutdatedShown).mock.calls).toEqual(Array(noted).fill(['test-pubky', refusal]));
			const shown = jest.mocked(showToast).mock.calls.filter(([toast]) => toast.description === refusal.message);
			expect(shown).toHaveLength(noted);
		});

		it('blocks approval while the request does not check out', async () => {
			jest.mocked(reviewDispatchEnrollment).mockResolvedValue(err('the app request does not verify'));
			mountRequest(dispatchUrl, dispatchDetails);
			await act(async () => undefined);

			expect(screen.getByText('the app request does not verify')).toBeVisible();
			await approve();
			expect(approveDispatchEnrollment).not.toHaveBeenCalled();
		});
	});

	it('refuses an empty parent selection', async () => {
		mountRequest(parentUrl, { ...holderRequest, capabilities: [{ path: '/priv/', permission: 'e' }] });
		expect(screen.getByText('auth.trustWarning')).toBeVisible();
		expect(screen.getByText('auth.parentEmptySelection')).toBeVisible();
		await approve();
		expect(authWithCapabilities).not.toHaveBeenCalled();
		expect(auth).not.toHaveBeenCalled();
	});

	it('approves storage-only scopes without signing up or republishing a stale homeserver', async () => {
		jest.mocked(getPubkyDataFromStore).mockReturnValue({
			...defaultPubkyState,
			signedUp: false,
			homeserver: 'previous-homeserver.example',
		});
		mountRequest(parentUrl, { ...holderRequest, capabilities: [{ path: '/pub/app/', permission: 'r' }] });
		expect(screen.queryByRole('switch')).toBeNull();
		await approve();
		expect(authWithCapabilities).toHaveBeenCalledWith(parentUrl, 'identity-secret', '/pub/app/:r');
		expect(signUp).not.toHaveBeenCalled();
		expect(republishHomeserver).not.toHaveBeenCalled();
		expect(screen.getByTestId('ConfirmAuthSuccessButton')).toBeVisible();
	});

	it.each(['signin_grant', 'parent_grant'] as const)(
		'approves %s with a Bitkit-adopted identity',
		async kind => {
			const secret = 'a'.repeat(64);
			jest.mocked(getPubkyDataFromStore).mockReturnValue({ ...defaultPubkyState, sourceApp: 'to.bitkit' });
			NativeModules.SharedPubky.getExternalSecret.mockResolvedValueOnce(secret);
			jest.mocked(getPublicKeyFromSecretKey).mockResolvedValueOnce(ok({ public_key: 'test-pubky', uri: '' }));
			const isParent = kind === 'parent_grant';
			const url = isParent
				? mountRequest(parentUrl, holderRequest)
				: renderRequest(holderRequest.capabilities);
			await approve();
			expect(NativeModules.SharedPubky.getExternalSecret).toHaveBeenCalledWith('test-pubky', 'to.bitkit');
			expect(authWithCapabilities).toHaveBeenCalledWith(
				url,
				secret,
				isParent ? '/priv/:rw,/pub/:rw' : '/priv/:rwe,/pub/:rw',
			);
			expect(getPubkySigningSecret).not.toHaveBeenCalled();
			expect(signUp).not.toHaveBeenCalled();
			expect(screen.getByTestId('ConfirmAuthSuccessButton')).toBeVisible();
		},
	);

	it('can cancel parent approval while the signing key is still being read', async () => {
		const { promise, resolve } = Promise.withResolvers<ReturnType<typeof ok<string>>>();
		jest.mocked(getPubkySigningSecret).mockReturnValueOnce(promise);
		mountRequest(parentUrl, holderRequest, callbacks);
		await approve();
		await expectDuplicateRejected();
		expect(getPubkySigningSecret).toHaveBeenCalledTimes(1);
		await act(async () => {
			mockDismissSheet?.();
			resolve(ok('identity-secret'));
		});
		expect(openXCancel).toHaveBeenCalledTimes(1);
		expect(openXCancel).toHaveBeenCalledWith(callbacks);
		expect(authWithCapabilities).not.toHaveBeenCalled();
		expect(openXSuccess).not.toHaveBeenCalled();
		expect(openXError).not.toHaveBeenCalled();
	});

	it('waits for native parent delivery through backgrounding and both deadlines', async () => {
		const addListener = jest.spyOn(AppState, 'addEventListener');
		const finish = delayDelivery();
		mountRequest(parentUrl, holderRequest, callbacks);
		await approve();
		expect(screen.getByText('auth.parentSending')).toBeVisible();
		expect(screen.queryByTestId('AuthHeaderProgress')).toBeNull();
		const background = addListener.mock.calls.find(([event]) => event === 'change')![1];
		await act(async () => {
			background('background');
			jest.advanceTimersByTime(61000);
		});
		expect(screen.getByTestId('ConfirmAuthAuthorizeButton')).toBeDisabled();
		await approve();
		expect(authWithCapabilities).toHaveBeenCalledTimes(1);
		expect(hideSheet).not.toHaveBeenCalled();
		expect(openXCancel).not.toHaveBeenCalled();
		expect(openXError).not.toHaveBeenCalled();
		await act(async () => finish(ok('success')));
		expect(openXSuccess).toHaveBeenCalledTimes(1);
		expect(openXSuccess).toHaveBeenCalledWith(callbacks);
	});

	it.each(['success', 'error', 'QR error'])(
		'reports %s after dismissal without closing a newer request',
		async outcome => {
			const finish = delayDelivery();
			const success = outcome === 'success';
			mountRequest(parentUrl, holderRequest, outcome === 'QR error' ? undefined : callbacks);
			await approve();
			act(() => mockDismissSheet?.());
			await cleanupAsync();
			renderRequest([]);

			await expectDuplicateRejected();
			await act(async () => finish(success ? ok('success') : err('relay unavailable')));
			expect(authWithCapabilities).toHaveBeenCalledTimes(1);
			expect(openXCancel).not.toHaveBeenCalled();
			expect(openXSuccess).toHaveBeenCalledTimes(success ? 1 : 0);
			// The list of authorized apps has the new one, too.
			expect(syncAuthorizedGrantsAfterAuth).toHaveBeenCalledTimes(success ? 1 : 0);
			expect(openXError).toHaveBeenCalledTimes(outcome === 'error' ? 1 : 0);
			if (success) expect(openXSuccess).toHaveBeenCalledWith(callbacks);
			if (outcome === 'error')
				expect(openXError).toHaveBeenCalledWith(callbacks, 'AUTH_FAILED', 'relay unavailable');
			if (outcome === 'QR error') {
				expect(showToast).toHaveBeenCalledWith(
					expect.objectContaining({ type: 'error', description: 'relay unavailable' }),
				);
			}
			expect(hideSheet).not.toHaveBeenCalled();
			expect(screen.getByTestId('ConfirmAuthAuthorizeButton')).toBeVisible();
		},
	);

	it('reports a parent signing error and waits for a fresh swipe to retry', async () => {
		jest.mocked(authWithCapabilities).mockResolvedValueOnce(err('relay unavailable'));
		mountRequest(parentUrl, holderRequest, callbacks);
		await approve();
		expect(authWithCapabilities).toHaveBeenCalledTimes(1);
		expect(openXSuccess).not.toHaveBeenCalled();
		expect(openXError).toHaveBeenCalledWith(callbacks, 'AUTH_FAILED', 'relay unavailable');
		expect(screen.queryByTestId('ConfirmAuthSuccessButton')).toBeNull();
		expect(screen.getByTestId('ConfirmAuthAuthorizeButton')).not.toBeDisabled();
		await approve();
		expect(authWithCapabilities).toHaveBeenCalledTimes(2);
		expect(openXSuccess).toHaveBeenCalledWith(callbacks);
		expect(openXCancel).not.toHaveBeenCalled();
	});

	it.each([false, true])(
		'only cancels Android auth on focus loss when protection is enabled (%s)',
		async requireDeviceAuth => {
			mockRequireDeviceAuth = requireDeviceAuth;
			jest.replaceProperty(Platform, 'OS', 'android');
			const listeners = new Map<string, () => void>();
			jest.spyOn(AppState, 'addEventListener').mockImplementation(((event: string, listener: () => void) => {
				listeners.set(event, listener);
				return { remove: () => listeners.delete(event) };
			}) as never);
			let finishNetworkCheck!: (online: boolean) => void;
			jest.mocked(checkNetworkConnection).mockReturnValueOnce(
				new Promise(resolve => {
					finishNetworkCheck = resolve;
				}),
			);
			const result = performAuth({
				pubky: 'test-pubky',
				authUrl: 'pubkyauth://request',
				dispatch: mockDispatch,
			});
			await act(async () => {});
			expect(checkNetworkConnection).toHaveBeenCalledTimes(1);
			listeners.get('blur')?.();
			finishNetworkCheck(true);
			expect((await result).isOk()).toBe(!requireDeviceAuth);
			expect(auth).toHaveBeenCalledTimes(requireDeviceAuth ? 0 : 1);
		},
	);

	it('requires successful device authentication before loading credentials or authorizing', async () => {
		mockRequireDeviceAuth = true;
		renderRequest([]);
		NativeModules.DeviceAuthentication.authenticate.mockRejectedValueOnce({ code: 'failed' });
		await approve();
		expect(getPubkySigningSecret).not.toHaveBeenCalled();
		expect(auth).not.toHaveBeenCalled();
		expect(openXSuccess).not.toHaveBeenCalled();
		expect(openXError).not.toHaveBeenCalled();
		await approve();
		expect(NativeModules.DeviceAuthentication.authenticate).toHaveBeenCalledTimes(2);
		expect(auth).toHaveBeenCalledTimes(1);
		expect(NativeModules.DeviceAuthentication.authenticate.mock.invocationCallOrder[1]).toBeLessThan(
			jest.mocked(getPubkySigningSecret).mock.invocationCallOrder[0],
		);
	});

	it('enforces authentication for direct callers and adopted identities before accessing the native shared secret', async () => {
		mockRequireDeviceAuth = true;
		jest.mocked(getPubkyDataFromStore).mockReturnValue({ ...defaultPubkyState, sourceApp: 'to.bitkit' });
		NativeModules.DeviceAuthentication.authenticate.mockRejectedValueOnce({ code: 'cancelled' });
		const result = await performAuth({
			pubky: 'external-identity',
			authUrl: 'pubkyauth://request',
			dispatch: mockDispatch,
		});
		expect(result.isErr()).toBe(true);
		expect(NativeModules.SharedPubky.getExternalSecret).not.toHaveBeenCalled();
		expect(auth).not.toHaveBeenCalled();
	});

	it('never signs a Dispatch link in as a plain request without its review', async () => {
		mockRequireDeviceAuth = false;
		const result = await performAuth({
			pubky: 'test-pubky',
			authUrl: 'pubkyauth://request?x-pubky-dispatch-request=e30',
			dispatch: mockDispatch,
		});
		expect(!result.isOk() && result.error.message).toBe('auth.dispatchRefused.any');
		expect(auth).not.toHaveBeenCalled();
		expect(authWithCapabilities).not.toHaveBeenCalled();
		expect(approveDispatchEnrollment).not.toHaveBeenCalled();
	});

	it('aborts before signing when beforeSign returns an error (H050)', async () => {
		mockRequireDeviceAuth = false;
		const expiredError = new Error('expired');
		const result = await performAuth({
			pubky: 'test-pubky',
			authUrl: 'pubkyauth://request',
			dispatch: mockDispatch,
			beforeSign: () => err(expiredError),
		});
		expect(result.isErr()).toBe(true);
		if (result.isErr()) {
			expect(result.error).toBe(expiredError);
		}
		expect(auth).not.toHaveBeenCalled();
	});

	it('cancels the native challenge on dismissal and ignores late success', async () => {
		mockRequireDeviceAuth = true;
		let resolve!: (success: boolean) => void;
		NativeModules.DeviceAuthentication.authenticate.mockImplementationOnce(
			() =>
				new Promise(res => {
					resolve = res;
				}),
		);
		renderRequest([], { xSuccess: 'example://success', xCancel: 'example://cancel' });
		await approve();
		await act(async () => {
			mockDismissSheet?.();
		});
		expect(NativeModules.DeviceAuthentication.cancel).toHaveBeenCalledTimes(1);
		await act(async () => {
			resolve(true);
		});
		expect(getPubkySigningSecret).not.toHaveBeenCalled();
		expect(auth).not.toHaveBeenCalled();
		expect(openXSuccess).not.toHaveBeenCalled();
		expect(openXCancel).toHaveBeenCalledTimes(1);
	});

	it('expires the confirmation while the device prompt is still pending', async () => {
		mockRequireDeviceAuth = true;
		NativeModules.DeviceAuthentication.authenticate.mockImplementationOnce(() => new Promise(() => {}));
		renderRequest([]);
		await approve();
		await act(async () => {
			jest.advanceTimersByTime(60000);
		});
		expect(NativeModules.DeviceAuthentication.cancel).toHaveBeenCalled();
		expect(auth).not.toHaveBeenCalled();
		expect(openXSuccess).not.toHaveBeenCalled();
		expect(hideSheet).toHaveBeenCalledWith('auth');
	});

	it('does not authorize if credential retrieval completes after the network deadline', async () => {
		let resolve!: (value: ReturnType<typeof ok<string>>) => void;
		jest.mocked(getPubkySigningSecret).mockImplementationOnce(
			() =>
				new Promise(res => {
					resolve = res;
				}),
		);
		renderRequest([]);
		await approve();
		await act(async () => {
			jest.advanceTimersByTime(20000);
		});
		await act(async () => {
			resolve(ok('late-secret'));
		});
		expect(auth).not.toHaveBeenCalled();
		expect(openXSuccess).not.toHaveBeenCalled();
	});

	it.each(['ios', 'android'] as const)('keeps header progress until authorized on %s', async platform => {
		jest.replaceProperty(Platform, 'OS', platform);
		renderRequest([]);
		expect(screen.getByTestId('AuthHeaderProgress')).toBeTruthy();
		await approve();
		expect(screen.queryByTestId('AuthHeaderProgress')).toBeNull();
		expect(screen.getByText('auth.authorizedTitle')).toBeTruthy();
	});

	it.each([false, true])(
		'omits the app-selected identity notice with Details preference %s',
		async alwaysShowDetails => {
			mockAlwaysShowDetails = alwaysShowDetails;
			renderRequest([{ path: '/pub/example.app/', permission: 'rw' }], undefined, 'test-pubky');
			expect(screen.queryByTestId('ConfirmAuthExpectedIdentity')).toBeNull();
			expect(screen.getByTestId('mock-auth-identity')).toBeVisible();
			if (!alwaysShowDetails) {
				fireEvent.press(screen.getByTestId('ConfirmAuthShowDetailsButton'));
				expect(screen.queryByTestId('ConfirmAuthExpectedIdentity')).toBeNull();
				fireEvent.press(screen.getByTestId('auth-back-button'));
				expect(screen.queryByTestId('ConfirmAuthExpectedIdentity')).toBeNull();
			}
			await approve();
			expect(auth).toHaveBeenCalledTimes(1);
			expect(screen.getByTestId('ConfirmAuthSuccessButton')).toBeVisible();
		},
	);

	it('starts with basics by default, omits any verified-origin shield, and opens details without changing the saved preference', () => {
		renderRequest([{ path: '/pub/pubky.app/', permission: 'rw' }]);
		expect(screen.getByTestId('ConfirmAuthShowDetailsButton')).toBeVisible();
		expect(screen.queryByTestId('PasskeyConsentHeaderVerifiedShield')).toBeNull();
		expect(screen.queryByText('/pub/pubky.app/')).toBeNull();
		fireEvent.press(screen.getByTestId('ConfirmAuthShowDetailsButton'));
		expect(screen.getByText('/pub/pubky.app/')).toBeTruthy();
		expect(screen.getByText('https://relay.example.com/inbox')).toBeTruthy();
		expect(mockDispatch).not.toHaveBeenCalled();
	});

	it.each([1, 2])('returns to the previous auth screen from basics at stack index %i', index => {
		mockStackIndex = index;
		renderRequest([]);
		fireEvent.press(screen.getByTestId('auth-back-button'));
		expect(mockGoBack).toHaveBeenCalledTimes(1);
		expect(openXCancel).not.toHaveBeenCalled();
	});

	it('returns from details to basics before navigating back in the auth stack', () => {
		mockStackIndex = 1;
		renderRequest([]);
		fireEvent.press(screen.getByTestId('ConfirmAuthShowDetailsButton'));
		fireEvent.press(screen.getByTestId('auth-back-button'));
		expect(screen.getByTestId('ConfirmAuthShowDetailsButton')).toBeVisible();
		expect(mockGoBack).not.toHaveBeenCalled();
		fireEvent.press(screen.getByTestId('auth-back-button'));
		expect(mockGoBack).toHaveBeenCalledTimes(1);
		expect(openXCancel).not.toHaveBeenCalled();
	});

	it('does not show a back button in basics when the auth request is the root screen', () => {
		renderRequest([]);
		expect(screen.queryByTestId('auth-back-button')).toBeNull();
	});

	it('declines a nested parent review once on Android hardware back', () => {
		jest.replaceProperty(Platform, 'OS', 'android');
		mockStackIndex = 1;
		const addListener = jest.spyOn(BackHandler, 'addEventListener').mockReturnValue({ remove: jest.fn() });
		mountRequest(parentUrl, holderRequest, callbacks);
		const handler = addListener.mock.calls[0][1];
		act(() => {
			expect(handler({ type: 'hardwareBackPress', timeStamp: 0 })).toBe(true);
		});
		expect(hideSheet).toHaveBeenCalledWith('auth');
		expect(openXCancel).toHaveBeenCalledWith(callbacks);
		mockDismissSheet?.();
		expect(openXCancel).toHaveBeenCalledTimes(1);
		expect(authWithCapabilities).not.toHaveBeenCalled();
	});

	it('handles Android hardware back in details without leaving the request', () => {
		jest.replaceProperty(Platform, 'OS', 'android');
		const remove = jest.fn();
		const addListener = jest.spyOn(BackHandler, 'addEventListener').mockReturnValue({ remove });
		renderRequest([{ path: '/priv/chat/', permission: 'rwe' }]);
		expect(addListener).not.toHaveBeenCalled();
		fireEvent.press(screen.getByTestId('ConfirmAuthShowDetailsButton'));
		fireEvent.press(screen.getByRole('switch'));
		const handler = addListener.mock.calls[0][1];
		act(() => {
			expect(handler({ type: 'hardwareBackPress', timeStamp: 0 })).toBe(true);
		});
		expect(remove).toHaveBeenCalledTimes(1);
		expect(screen.getByTestId('ConfirmAuthShowDetailsButton')).toBeVisible();
		expect(screen.getByTestId('mock-auth-summary').props.capabilities).toEqual([
			{ path: '/priv/chat/', permission: 'rw' },
		]);
		expect(mockGoBack).not.toHaveBeenCalled();
		expect(openXCancel).not.toHaveBeenCalled();
	});

	it('opens details immediately when the preference is enabled', () => {
		mockAlwaysShowDetails = true;
		renderRequest([{ path: '/pub/pubky.app/', permission: 'rw' }]);
		expect(screen.getByText('/pub/pubky.app/')).toBeTruthy();
		expect(screen.queryByTestId('ConfirmAuthShowDetailsButton')).toBeNull();
	});

	it.each([5, 12])('keeps the identity and swipe outside the scrollable list of %i scopes', count => {
		mockAlwaysShowDetails = true;
		renderRequest(
			Array.from({ length: count }, (_, index) => ({ path: `/priv/scope-${index + 1}/`, permission: 'rwe' })),
		);
		const details = screen.getByTestId('ConfirmAuthDetailsScrollView');
		expect(details).toHaveStyle({ flex: 1 });
		expect(StyleSheet.flatten(details.props.contentContainerStyle)).toMatchObject({ flexGrow: 1 });
		expect(within(details).getAllByRole('switch')).toHaveLength(1);
		expect(within(details).getByText(`/priv/scope-${count}/`)).toBeTruthy();
		expect(within(details).queryByTestId('mock-auth-identity')).toBeNull();
		expect(within(details).queryByTestId('ConfirmAuthAuthorizeButton')).toBeNull();
		expect(screen.getByTestId('mock-auth-identity')).toBeVisible();
		expect(screen.getByTestId('ConfirmAuthAuthorizeButton')).toBeVisible();
	});

	it('declines all encrypted scopes together and preserves all read/write permissions', async () => {
		mockAlwaysShowDetails = true;
		const authUrl = renderRequest([
			{ path: '/priv/chat/', permission: 'rwe' },
			{ path: '/priv/photos/', permission: 're' },
			{ path: '/pub/keys/', permission: 'e' },
			{ path: '/pub/profile/', permission: 'w' },
		]);
		fireEvent.press(screen.getByRole('switch'));
		// Keep declined requests available so users can reconsider before approving.
		expect(screen.getByText('/pub/keys/')).toBeTruthy();
		await approve();
		expect(authWithCapabilities).toHaveBeenCalledWith(
			authUrl,
			'identity-secret',
			'/priv/chat/:rw,/priv/photos/:r,/pub/profile/:w',
		);
		expect(auth).not.toHaveBeenCalled();
		expect(screen.getByTestId('mock-auth-summary').props).toMatchObject({
			authorized: true,
			capabilities: [
				{ path: '/priv/chat/', permission: 'rw' },
				{ path: '/priv/photos/', permission: 'r' },
				{ path: '/pub/profile/', permission: 'w' },
			],
		});
		expect(screen.queryAllByRole('switch')).toHaveLength(0);
		expect(screen.queryByText('/pub/keys/')).toBeNull();
		expect(screen.getByTestId('ConfirmAuthSuccessButton')).toBeVisible();
	});

	it('preserves encryption choices when moving between basics and details', async () => {
		const authUrl = renderRequest([{ path: '/priv/chat/', permission: 'rwe' }]);
		fireEvent.press(screen.getByTestId('ConfirmAuthShowDetailsButton'));
		fireEvent.press(screen.getByRole('switch'));
		fireEvent.press(screen.getByTestId('auth-back-button'));
		expect(screen.getByTestId('mock-auth-summary').props.capabilities).toEqual([
			{ path: '/priv/chat/', permission: 'rw' },
		]);
		fireEvent.press(screen.getByTestId('ConfirmAuthShowDetailsButton'));
		expect(screen.getByRole('switch')).toHaveProp('accessibilityState', { checked: false, disabled: false });
		await approve();
		expect(authWithCapabilities).toHaveBeenCalledWith(authUrl, 'identity-secret', '/priv/chat/:rw');
	});

	it.each(['/priv/chat/', '/priv/chat/file.json', '/'])(
		'uses an empty approval when encryption-only access is declined for %s',
		async path => {
			mockAlwaysShowDetails = true;
			const authUrl = renderRequest([{ path, permission: 'e' }]);
			fireEvent.press(screen.getByRole('switch'));
			await approve();
			expect(authWithCapabilities).toHaveBeenCalledWith(authUrl, 'identity-secret', '');
			expect(auth).not.toHaveBeenCalled();
			expect(screen.getByTestId('mock-auth-summary').props.capabilities).toEqual([]);
		},
	);

	it('can restore all encrypted scopes before approving', async () => {
		mockAlwaysShowDetails = true;
		const authUrl = renderRequest([
			{ path: '/priv/chat/', permission: 'rwe' },
			{ path: '/priv/photos/', permission: 'e' },
		]);
		fireEvent.press(screen.getByRole('switch'));
		fireEvent.press(screen.getByRole('switch'));
		await approve();
		expect(authWithCapabilities).toHaveBeenCalledWith(
			authUrl,
			'identity-secret',
			'/priv/chat/:rwe,/priv/photos/:e',
		);
	});

	it.each([{ capabilities: [] }, { capabilities: [{ path: '/pub/profile/', permission: 'rw' }] }])(
		'uses the original auth method without encryption (%j)',
		async ({ capabilities }) => {
			const authUrl = renderRequest(capabilities);
			expect(screen.queryAllByRole('switch')).toHaveLength(0);
			await approve();
			expect(auth).toHaveBeenCalledWith(authUrl, 'identity-secret');
			expect(authWithCapabilities).not.toHaveBeenCalled();
		},
	);

	it('lets an app that the user revoked in again before anything is signed', async () => {
		renderRequest([]);
		const saved = Promise.withResolvers<() => void>();
		jest.mocked(allowRevokedApp).mockReturnValueOnce(saved.promise);
		await approve();
		expect(jest.mocked(allowRevokedApp).mock.calls).toEqual([[expect.any(String), 'example.app']]);
		expect(auth).not.toHaveBeenCalled();
		await act(async () => saved.resolve(() => undefined));
		expect(auth).toHaveBeenCalledTimes(1);
	});

	it.each<[string, boolean]>([
		['signs in', false],
		['stops before it signs', true],
	])('tells what a sign-in that %s may have given the app', async (_, isGivenNothing) => {
		jest.mocked(auth).mockResolvedValue(ok('success') as never);
		const endApproval = jest.fn();
		jest.mocked(allowRevokedApp).mockResolvedValueOnce(endApproval);
		const url = 'pubkyauth://signin_grant?caps=&relay=https%3A%2F%2Frelay.example.com&cid=app&cpk=c';
		await performAuth({
			pubky: 'pubky1',
			authUrl: url,
			dispatch: jest.fn(),
			beforeSign: () => (isGivenNothing ? err('changed') : ok(undefined)) as never,
		});
		expect(endApproval.mock.calls).toEqual([[isGivenNothing]]);
	});

	it.each([
		['My+App%2BShop', 'My App+Shop'],
		['100%', '100%'],
	])('reads its client ID as native does: %s', async (written, clientId) => {
		jest.mocked(auth).mockResolvedValue(ok('success') as never);
		const url = `pubkyauth://signin_grant?caps=&relay=https%3A%2F%2Frelay.example.com&cid=${written}&cpk=c`;
		await performAuth({ pubky: 'pubky1', authUrl: url, dispatch: jest.fn() });
		expect(jest.mocked(allowRevokedApp).mock.calls).toEqual([['pubky1', clientId]]);
	});

	it('shows the identity-only details for a request without data permissions', () => {
		mockAlwaysShowDetails = true;
		renderRequest([]);
		expect(screen.getByTestId('ConfirmAuthIdentityVerification')).toBeTruthy();
		expect(screen.getByText('auth.provePubkyControl')).toBeTruthy();
		expect(screen.getByText('auth.identityVerificationWarning')).toBeTruthy();
		expect(screen.queryAllByRole('switch')).toHaveLength(0);
	});

	it('preserves the selected permissions after failure and allows retry', async () => {
		mockAlwaysShowDetails = true;
		jest.mocked(authWithCapabilities).mockResolvedValue(err('Approval failed'));
		const authUrl = renderRequest([{ path: '/priv/chat/', permission: 'rwe' }]);
		fireEvent.press(screen.getByRole('switch'));
		await approve();
		expect(screen.getByRole('switch')).toHaveProp('accessibilityState', { checked: false, disabled: false });
		expect(screen.getByTestId('ConfirmAuthAuthorizeButton')).not.toBeDisabled();
		expect(openXError).toHaveBeenCalled();
		expect(syncAuthorizedGrantsAfterAuth).not.toHaveBeenCalled();
		jest.mocked(authWithCapabilities).mockResolvedValue(ok('success'));
		await approve();
		expect(authWithCapabilities).toHaveBeenCalledTimes(3);
		expect(authWithCapabilities).toHaveBeenLastCalledWith(authUrl, 'identity-secret', '/priv/chat/:rw');
		expect(screen.getByTestId('ConfirmAuthSuccessButton')).toBeVisible();
	});

	it('can approve a plain request again when Ring never learned whether the app got it', async () => {
		// The approval may have arrived: the answer to it is what got lost.
		jest.mocked(auth).mockReturnValueOnce(new Promise(() => undefined));
		const authUrl = renderRequest([{ path: '/pub/app/', permission: 'rw' }]);
		await approve();
		await act(async () => jest.advanceTimersByTime(20000));
		expect(showToast).toHaveBeenCalledWith(expect.objectContaining({ description: 'auth.timeoutError' }));
		expect(hideSheet).not.toHaveBeenCalled();

		jest.mocked(auth).mockResolvedValueOnce(ok(['success']));
		await approve();
		expect(auth).toHaveBeenCalledTimes(2);
		expect(auth).toHaveBeenLastCalledWith(authUrl, 'identity-secret');
		expect(screen.getByTestId('ConfirmAuthSuccessButton')).toBeVisible();
	});

	it.each(['/priv/chat/:rw', ''])(
		'preserves approval through automatic session retry (%j)',
		async approved => {
			mockAlwaysShowDetails = true;
			jest.mocked(authWithCapabilities).mockResolvedValueOnce(err('Session expired'));
			const authUrl = renderRequest([{ path: '/priv/chat/', permission: approved ? 'rwe' : 'e' }]);
			fireEvent.press(screen.getByRole('switch'));
			await approve();
			expect(signIn).toHaveBeenCalledTimes(1);
			expect(authWithCapabilities).toHaveBeenCalledTimes(2);
			for (const call of jest.mocked(authWithCapabilities).mock.calls)
				expect(call).toEqual([authUrl, 'identity-secret', approved]);
		},
	);

	it('does not restart the timeout when showing details or changing encryption', () => {
		renderRequest([{ path: '/priv/chat/', permission: 'rwe' }]);
		act(() => {
			jest.advanceTimersByTime(30000);
		});
		fireEvent.press(screen.getByTestId('ConfirmAuthShowDetailsButton'));
		fireEvent.press(screen.getByRole('switch'));
		act(() => {
			jest.advanceTimersByTime(30000);
		});
		expect(openXCancel).toHaveBeenCalledTimes(1);
		expect(hideSheet).toHaveBeenCalledWith('auth');
	});

	it('cancels an unanswered request when the sheet is dismissed', () => {
		renderRequest([]);
		act(() => mockDismissSheet?.());
		expect(openXCancel).toHaveBeenCalledTimes(1);
	});

	it.each([
		[
			'ConfirmAuth',
			(link: string) => ({
				screen: 'ConfirmAuth',
				params: { authUrl: link, authDetails: { client_id: 'example.app' } },
			}),
		],
		['the choice of a pubky', (link: string) => ({ screen: 'SelectPubky', params: { deepLink: link } })],
		['the passkey prompt', (link: string) => ({ pendingAuth: { parsedInput: { rawInput: link } } })],
	])('tells the app nothing when it asks again and %s replaces the sheet', (_, params) => {
		const link = renderRequest([], { xCancel: 'example://cancel' });
		// The same request, or a new one of the same app.
		const newer = link.replace('epk=ephemeral-key', 'epk=another-key');
		act(() => mockDismissSheet?.('RESET', { routes: [{ name: 'Home' }, { name: 'Sheet', params: params(newer) }] }));
		cleanup();
		act(() => {
			jest.advanceTimersByTime(60000);
		});
		expect(openXCancel).not.toHaveBeenCalled();
	});

	const picker = (link: string) => ({ screen: 'SelectPubky', params: { deepLink: link } });
	const passkeyPrompt = (link: string) => ({ pendingAuth: { parsedInput: { rawInput: link } } });

	it.each([
		['the choice of a pubky', picker, 1],
		['the passkey prompt', passkeyPrompt, 1],
		['the choice of a pubky', picker, 3],
		['the passkey prompt', passkeyPrompt, 3],
	])('knows the same app in a link that is wrapped whole, too: %s, %#', (_, params, wraps) => {
		const link = renderRequest([], { xCancel: 'example://cancel' });
		let wrapped = `${link}&x-cancel=${encodeURIComponent('example://cancel')}`;
		for (let wrap = 0; wrap < wraps; wrap += 1) wrapped = encodeURIComponent(wrapped);
		const sheet = { name: 'Sheet', params: params(`pubkyring://${wrapped}`) };
		act(() => mockDismissSheet?.('RESET', { routes: [{ name: 'Home' }, sheet] }));
		expect(openXCancel).not.toHaveBeenCalled();
	});

	it('knows the same app in a link with white space around it', () => {
		renderRequest([], { xCancel: 'example://cancel' });
		const params = picker(' pubkyauth://signin_grant?cid=example.app\n');
		act(() => mockDismissSheet?.('RESET', { routes: [{ name: 'Home' }, { name: 'Sheet', params }] }));
		expect(openXCancel).not.toHaveBeenCalled();
	});

	it('goes by the parsed callback where the passkey prompt has one', () => {
		renderRequest([], { xCancel: 'example://cancel' });
		const { pendingAuth } = passkeyPrompt('pubkyauth://signin_grant?cid=other.app');
		const data = { params: { xCallback: { xCancel: 'example://other' } } };
		const params = { pendingAuth: { parsedInput: { ...pendingAuth.parsedInput, data } } };
		act(() => mockDismissSheet?.('RESET', { routes: [{ name: 'Home' }, { name: 'EnablePasskeySheet', params }] }));
		expect(openXCancel).not.toHaveBeenCalled();
	});

	it.each([
		['example://cancel', 'example://refused', 0],
		['https://shop.example/cancel', 'https://shop.example/other?request=2', 0],
		['https://shop.example:443/cancel', 'https://Shop.example/other', 0],
		['https://shop.example/cancel', 'https://shop.example:0443/other', 0],
		['http://shop.example:0080/cancel', 'http://shop.example/other', 0],
		['https://shop.example/cancel', 'https://shop.example:4430/cancel', 1],
		['https://shop.example/cancel', 'https://shop.example.other/cancel', 1],
		['https://shop.example/cancel', 'https://shop.example:8443/cancel', 1],
		['https://shop.example/cancel', 'https://another.example/cancel', 1],
		['https:///cancel', 'https:///other', 1],
	])('goes by the app that %s leads to when a request for another one follows from %s', (xCancel, next, cancels) => {
		renderRequest([], { xCancel });
		// Bitkit asks for each shop, so its requests name different apps.
		const newer = `pubkyauth://signin_grant?cid=other.app&x-cancel=${encodeURIComponent(next)}`;
		const sheet = { name: 'Sheet', params: { screen: 'SelectPubky', params: { deepLink: newer } } };
		act(() => mockDismissSheet?.('RESET', { routes: [{ name: 'Home' }, sheet] }));
		expect(openXCancel).toHaveBeenCalledTimes(cancels);
	});

	it.each([
		['the same app, written another way', 'cid=example%2Eapp', 0],
		['an app whose relay has its name', 'cid=other.app&relay=https%3A%2F%2Frelay.example.app%2Finbox', 1],
		['an app that asks for its data', 'cid=other.app&caps=%2Fpub%2Fexample.app%2F%3Ar', 1],
		['an app whose name begins with its name', 'cid=example.app.other', 1],
		['the same app, before a fragment', 'cid=example.app#done', 0],
		['an app that names it in a fragment', 'cid=other.app#&cid=example.app', 1],
		['an app whose relay names it', 'relay=https://relay.other/inbox?cid=example.app&cid=other.app', 1],
		['a request without one whose secret reads like it', 'secret=example.app', 1],
		['an app that returns to the same place after an error', 'cid=other.app&x-cancel=&x-error=example://e', 0],
	])('goes by the client ID of the newer request: %s', (_, query, cancels) => {
		renderRequest([], { xCancel: 'example://cancel' });
		const params = { deepLink: `pubkyauth://signin_grant?${query}` };
		const sheet = { name: 'AuthSheet', params: { screen: 'SelectPubky', params } };
		act(() => mockDismissSheet?.('RESET', { routes: [{ name: 'Home' }, sheet] }));
		expect(openXCancel).toHaveBeenCalledTimes(cancels);
	});

	it.each([
		[
			'another app',
			{
				screen: 'ConfirmAuth',
				params: { authUrl: 'pubkyauth://signin_grant?cid=other.app', authDetails: { client_id: 'other.app' } },
			},
		],
		['an import', { pubky: 'imported' }],
	])('cancels once when %s replaces the sheet', (_, params) => {
		renderRequest([], { xCancel: 'example://cancel' });
		// The screen below can be this app's own page.
		const below = { name: 'AuthorizedGrant', params: { grant: { client_id: 'example.app' } } };
		act(() => mockDismissSheet?.('RESET', { routes: [below, { name: 'Sheet', params }] }));
		cleanup();
		act(() => {
			jest.advanceTimersByTime(60000);
		});
		expect(openXCancel).toHaveBeenCalledTimes(1);
		expect(openXCancel).toHaveBeenCalledWith({ xCancel: 'example://cancel' });
	});

	it.each([
		['first', 0],
		['second', 1],
	])('goes by the secret for a request that names no app: %s', (secret, cancels) => {
		const details = { kind: 'signin', relay: 'https://relay.example.com', secret: 'first', capabilities: [] };
		mountRequest('pubkyauth://signin?secret=first', details as PubkyAuthDetails, { xCancel: 'example://cancel' });
		const params = { screen: 'SelectPubky', params: { deepLink: `pubkyauth://signin?secret=${secret}` } };
		const newer = { name: 'AuthSheet', params };
		act(() => mockDismissSheet?.('RESET', { routes: [{ name: 'Home' }, newer] }));
		expect(openXCancel).toHaveBeenCalledTimes(cancels);
	});

	describe('beside a newer request in the Android link sheet', () => {
		const askInLinkSheet = (app = 'example.app', expectedSigner?: string): void => {
			beginAuthReview();
			noteLinkReview({
				action: InputAction.Auth,
				params: { kind: 'signin_grant', expectedSigner } as AuthParams,
				rawUrl: `pubkyauth://signin_grant?cid=${app}&relay=https%3A%2F%2Frelay.example.com%2Finbox`,
			});
		};

		it.each([
			['of the same app for any pubky', 'example.app', undefined, 0],
			['of the same app for the same pubky', 'example.app', 'test-pubky', 0],
			['of the same app for another pubky', 'example.app', 'other-pubky', 1],
			['of another app', 'other.app', undefined, 1],
		])('cancels at its deadline only if the app still waits for it: %s', (_, app, signer, cancels) => {
			renderRequest([], { xCancel: 'example://cancel' });
			askInLinkSheet(app, signer);
			act(() => {
				jest.advanceTimersByTime(119999);
			});
			expect(hideSheet).not.toHaveBeenCalled();
			act(() => {
				jest.advanceTimersByTime(1);
			});
			expect(hideSheet).toHaveBeenCalledWith('auth');
			act(() => mockDismissSheet?.());
			expect(openXCancel).toHaveBeenCalledTimes(cancels);
		});

		it('starts the countdown again with the second wait', () => {
			renderRequest([], { xCancel: 'example://cancel' });
			askInLinkSheet();
			const countdown = screen.getByTestId('AuthHeaderProgress');
			act(() => {
				jest.advanceTimersByTime(59999);
			});
			expect(screen.getByTestId('AuthHeaderProgress')).toBe(countdown);
			act(() => {
				jest.advanceTimersByTime(1);
			});
			expect(screen.getByTestId('AuthHeaderProgress')).not.toBe(countdown);
		});

		it('still tells the app when the user denies it', () => {
			renderRequest([], { xCancel: 'example://cancel' });
			askInLinkSheet();
			act(() => mockDismissSheet?.());
			expect(openXCancel).toHaveBeenCalledTimes(1);
		});

		it('delivers an approval that is under way', async () => {
			const sent = Promise.withResolvers<Awaited<ReturnType<typeof auth>>>();
			jest.mocked(auth).mockReturnValueOnce(sent.promise);
			renderRequest([], { xSuccess: 'example://success', xCancel: 'example://cancel' });
			await approve();
			askInLinkSheet();
			await act(async () => sent.resolve(ok([])));
			expect(openXSuccess).toHaveBeenCalledTimes(1);
			expect(openXCancel).not.toHaveBeenCalled();
		});
	});

	it('does not end a request at its deadline while a newer link opens', () => {
		renderRequest([], { xCancel: 'example://cancel' });
		act(() => {
			jest.advanceTimersByTime(59999);
		});
		beginAuthReview();
		act(() => {
			jest.advanceTimersByTime(1);
		});
		expect(openXCancel).not.toHaveBeenCalled();
		expect(hideSheet).not.toHaveBeenCalled();
		// That link came to nothing, and this sheet is still open.
		act(() => {
			jest.advanceTimersByTime(60000);
		});
		expect(openXCancel).toHaveBeenCalledTimes(1);
		expect(hideSheet).toHaveBeenCalledWith('auth');
	});

	it('does not end a request while a second newer link opens', () => {
		renderRequest([], { xCancel: 'example://cancel' });
		for (let link = 0; link < 2; link += 1) {
			act(() => {
				jest.advanceTimersByTime(59999);
			});
			beginAuthReview();
			act(() => {
				jest.advanceTimersByTime(1);
			});
			expect(openXCancel).not.toHaveBeenCalled();
		}
		act(() => {
			jest.advanceTimersByTime(60000);
		});
		expect(openXCancel).toHaveBeenCalledTimes(1);
	});

	it.each([
		['minutes', 5 * 60000, true],
		['minutes', 5 * 60000, false],
		['half a second', 500, true],
		['half a second', 500, false],
	])('waits for the link that may have woken Ring %s past the deadline (%i ms, link=%s)', (_, late, linkArrives) => {
		renderRequest([], { xCancel: 'example://cancel' });
		// Suspended: the timer fires at once when Ring is opened again, before the link arrives.
		jest.setSystemTime(Date.now() + late);
		act(() => {
			jest.advanceTimersByTime(60000);
		});
		expect(openXCancel).not.toHaveBeenCalled();
		if (linkArrives) beginAuthReview();
		act(() => {
			jest.advanceTimersByTime(1000);
		});
		expect(openXCancel).toHaveBeenCalledTimes(linkArrives ? 0 : 1);
	});

	it('waits for such a link only once, however late the timers are', () => {
		renderRequest([], { xCancel: 'example://cancel' });
		for (const delay of [60000, 1000]) {
			expect(openXCancel).not.toHaveBeenCalled();
			jest.setSystemTime(Date.now() + 500);
			act(() => {
				jest.advanceTimersByTime(delay);
			});
		}
		expect(openXCancel).toHaveBeenCalledTimes(1);
		expect(hideSheet).toHaveBeenCalledWith('auth');
	});

	it('returns success to the calling app without also cancelling', async () => {
		renderRequest([], { xSuccess: 'example://success' });
		await approve();
		cleanup();
		expect(openXSuccess).toHaveBeenCalledWith({ xSuccess: 'example://success' });
		expect(openXCancel).not.toHaveBeenCalled();
	});

	it('triggers the passkey-ready hint fire-and-forget after deeplink auth succeeds and ignores hint failures', async () => {
		jest.mocked(publishPasskeyReadyHint).mockRejectedValueOnce(new Error('hint relay down'));
		const authUrl = renderRequest([], undefined, undefined, true);
		await approve();
		expect(publishPasskeyReadyHint).toHaveBeenCalledWith({ authUrl, isDeeplink: true });
		expect(screen.getByText('auth.authorizedTitle')).toBeTruthy();
	});

	it('does not publish a passkey-ready hint when auth fails', async () => {
		jest.mocked(auth).mockResolvedValue(err('relay timeout'));
		renderRequest([], undefined, undefined, true);
		await approve();
		expect(publishPasskeyReadyHint).not.toHaveBeenCalled();
	});
});
