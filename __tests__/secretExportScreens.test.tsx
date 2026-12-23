import React from 'react';
import { AppState, NativeModules, Platform } from 'react-native';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react-native';
import { err, ok } from '@synonymdev/result';
import RecoveryPhraseScreen from '../src/screens/RecoveryPhraseScreen';
import MigrateQRCode from '../src/screens/MigrateQRCode';
import RecoveryFilePassphraseScreen from '../src/screens/RecoveryFilePassphraseScreen';
import { getPubkySecretKey } from '../src/utils/pubky';
import { createRecoveryFile } from '@synonymdev/react-native-pubky';
import { backupPubky } from '../src/utils/rnfs';
import { usePrivacyCover } from '../src/hooks/usePrivacyCover';
import AddPubkyImportMnemonic from '../src/screens/AddPubkyImportMnemonic';
import { copyToClipboard } from '../src/utils/clipboard';
import { showToast } from '@synonymdev/react-native-toast';

jest.mock('../src/utils/store-helpers', () => ({
	getStore: () => ({
		settings: { requireDeviceAuth: true },
		pubky: { pubkys: { identity: { name: 'name' } } },
	}),
	getPubkyDataFromStore: () => ({}),
	getBackupPreference: () => mockBackupPreference,
}));
jest.mock('../src/utils/pubky', () => ({
	getPubkySecretKey: jest.fn(),
	truncatePubky: (value: string) => value,
	truncateStr: (value: string) => value,
}));
jest.mock('../src/i18n', () => ({ __esModule: true, default: { t: (key: string) => key } }));
jest.mock('react-i18next', () => ({
	useTranslation: () => ({
		t: (key: string, options?: { count?: number }) =>
			options?.count === undefined ? key : `${key}:${options.count}`,
	}),
	Trans: () => null,
}));
jest.mock('@react-navigation/native', () => ({
	useFocusEffect: (effect: () => void | (() => void)) => {
		require('react').useEffect(() => (mockFocused ? effect() : undefined), [effect, mockFocused]);
	},
}));
jest.mock('react-redux', () => ({
	useSelector: (selector: () => unknown) => selector(),
	useDispatch: () => jest.fn(),
}));
jest.mock('../src/store/selectors/pubkySelectors', () => ({
	getPubkyName: () => 'Identity',
	getPubkyKeys: () => mockPubkyKeys,
}));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
jest.mock('../src/components/MnemonicSuggestionAccessory', () => ({
	__esModule: true,
	default: () => null,
	getMnemonicSuggestionAccessoryId: () => 'suggestions',
}));
jest.mock('../src/hooks/usePubkyManagement', () => ({
	usePubkyManagement: () => ({ confirmPubkyBackup: jest.fn() }),
}));
jest.mock('../src/utils/helpers', () => ({
	isSmallScreen: () => true,
	generateBackupFileName: () => 'backup',
}));
jest.mock('../src/components/Sheet', () => ({ SheetScreen: require('react-native').View }));
jest.mock('../src/theme/components', () => ({ ThemedView: require('react-native').View }));
jest.mock('../src/theme/typography', () => {
	const { Text } = require('react-native');
	return {
		TextBaseM: Text,
		TextBaseB: Text,
		TextSmM: Text,
		TextSmB: Text,
		TextXsM: Text,
		TextXsB: Text,
		TextXsSb: Text,
	};
});
jest.mock('../src/components/PubkyCard', () => () => null);
jest.mock('../src/utils/clipboard', () => ({ copyToClipboard: jest.fn() }));
jest.mock('../src/components/BlurView', () => require('react-native').View);
jest.mock('../src/components/Button', () => {
	const ReactMock = require('react');
	const { Pressable, Text } = require('react-native');
	return ({ text, ...props }: { text: string }) =>
		ReactMock.createElement(Pressable, props, ReactMock.createElement(Text, null, text));
});
jest.mock('../src/components/TextField', () => {
	const ReactMock = require('react');
	const { TextInput, View } = require('react-native');
	return ({ rightElement, ...props }: { rightElement?: React.ReactNode }) =>
		ReactMock.createElement(View, null, ReactMock.createElement(TextInput, props), rightElement);
});
jest.mock('../src/components/AnimatedQR', () => {
	const ReactMock = require('react');
	const { Text } = require('react-native');
	return ({ data }: { data: unknown }) =>
		ReactMock.createElement(Text, { testID: 'qr-data' }, JSON.stringify(data));
});
jest.mock('../src/icons', () => ({ Eye: () => null, EyeOff: () => null, Key: () => null }));
jest.mock('../src/utils/secureWindow', () => ({ setSecureWindow: jest.fn() }));
jest.mock('../src/sheets/sheetNavigation', () => ({ hideSheet: jest.fn() }));
jest.mock('@adrianso/react-native-device-brightness', () => ({
	getBrightnessLevel: jest.fn(async () => 0.5),
	setBrightnessLevel: jest.fn(async () => undefined),
}));
jest.mock('@synonymdev/react-native-pubky', () => ({
	createRecoveryFile: jest.fn(),
	decryptRecoveryFile: jest.fn(),
}));
jest.mock('../src/utils/rnfs', () => ({ backupPubky: jest.fn() }));
jest.mock('@synonymdev/react-native-toast', () => ({ showToast: jest.fn() }));

const phrase = 'one two three four five six seven eight nine ten eleven twelve';
let mockFocused = true;
let mockPubkyKeys = ['identity'];
let mockBackupPreference = 'encryptedFile';
const mockAppStateListeners = new Set<(state: string) => void>();
const mockBackground = (state: string): void => {
	mockAppStateListeners.forEach(listener => listener(state));
};
beforeEach(() => {
	jest.clearAllMocks();
	mockFocused = true;
	mockPubkyKeys = ['identity'];
	mockBackupPreference = 'encryptedFile';
	mockAppStateListeners.clear();
	jest.spyOn(AppState, 'addEventListener').mockImplementation(((
		event: string,
		listener: (state: string) => void,
	) => {
		if (event === 'change') mockAppStateListeners.add(listener);
		return { remove: () => mockAppStateListeners.delete(listener) };
	}) as never);
	NativeModules.DeviceAuthentication = { authenticate: jest.fn(async () => true), cancel: jest.fn() };
	NativeModules.PrivacyCover = { setEnabled: jest.fn() };
	jest.mocked(getPubkySecretKey).mockImplementation(async (_, options) =>
		ok({ secretKey: 'private-key', mnemonic: options?.includeMnemonic === false ? '' : phrase }),
	);
	jest.mocked(createRecoveryFile).mockResolvedValue(ok('encrypted-content'));
	jest.mocked(backupPubky).mockResolvedValue(ok('backup.pkarr'));
});
afterEach(() => {
	cleanup();
	jest.restoreAllMocks();
});

const sensitiveScreens = [
	[
		'recovery phrase',
		<RecoveryPhraseScreen
			key="recovery"
			route={{ params: { pubky: 'identity' } } as never}
			navigation={{} as never}
		/>,
	],
	['migration QR', <MigrateQRCode key="migration" />],
] as const;

it.each(sensitiveScreens)('scopes the iOS privacy cover to the focused %s screen', (_, component) => {
	jest.replaceProperty(Platform, 'OS', 'ios');
	const { unmount } = render(component);
	expect(NativeModules.PrivacyCover.setEnabled).toHaveBeenLastCalledWith(true);
	act(() => mockBackground?.('inactive'));
	expect(NativeModules.PrivacyCover.setEnabled).toHaveBeenCalledTimes(1);
	unmount();
	expect(NativeModules.PrivacyCover.setEnabled).toHaveBeenLastCalledWith(false);
	expect(NativeModules.PrivacyCover.setEnabled).toHaveBeenCalledTimes(2);
});

it('disables the iOS cover on navigation blur and restores it on refocus without remounting', () => {
	jest.replaceProperty(Platform, 'OS', 'ios');
	const { rerender, unmount } = renderHook(() => usePrivacyCover());
	mockFocused = false;
	rerender({});
	expect(NativeModules.PrivacyCover.setEnabled).toHaveBeenLastCalledWith(false);
	mockFocused = true;
	rerender({});
	expect(NativeModules.PrivacyCover.setEnabled).toHaveBeenLastCalledWith(true);
	unmount();
	expect(NativeModules.PrivacyCover.setEnabled).toHaveBeenLastCalledWith(false);
	expect(NativeModules.PrivacyCover.setEnabled).toHaveBeenCalledTimes(4);
});

it('covers entered recovery words in the iOS app switcher while the import screen is focused', () => {
	jest.replaceProperty(Platform, 'OS', 'ios');
	const { rerender } = render(<AddPubkyImportMnemonic navigation={{} as never} route={{} as never} />);
	fireEvent.changeText(screen.getByTestId('MnemonicWordInput-1'), 'abandon');
	expect(screen.getByTestId('MnemonicWordInput-1').props.value).toBe('abandon');
	expect(NativeModules.PrivacyCover.setEnabled).toHaveBeenLastCalledWith(true);
	mockFocused = false;
	rerender(<AddPubkyImportMnemonic navigation={{} as never} route={{} as never} />);
	expect(NativeModules.PrivacyCover.setEnabled).toHaveBeenLastCalledWith(false);
});

it.each(sensitiveScreens)('leaves Android privacy protection unchanged on the %s screen', (_, component) => {
	jest.replaceProperty(Platform, 'OS', 'android');
	const { unmount } = render(component);
	unmount();
	expect(NativeModules.PrivacyCover.setEnabled).not.toHaveBeenCalled();
});

it.each(sensitiveScreens)(
	'does not reveal a late %s read after becoming inactive',
	async (name, component) => {
		let finishRead!: (result: Awaited<ReturnType<typeof getPubkySecretKey>>) => void;
		jest.mocked(getPubkySecretKey).mockReturnValueOnce(
			new Promise(resolve => {
				finishRead = resolve;
			}),
		);
		render(component);
		await act(async () => {
			fireEvent.press(
				screen.getByTestId(
					name === 'recovery phrase' ? 'RecoveryPhraseRevealButton' : 'MigrateQRCodeRevealButton',
				),
			);
		});
		expect(getPubkySecretKey).toHaveBeenCalledTimes(1);
		act(() => {
			mockBackground('inactive');
			mockBackground('active');
		});
		await act(async () => {
			finishRead(ok({ secretKey: 'private-key', mnemonic: phrase }));
		});
		if (name === 'recovery phrase') {
			expect(screen.queryByText('one')).toBeNull();
		} else {
			expect(screen.getByTestId('qr-data').props.children).not.toContain('private-key');
		}
	},
);

it('allows the inactive transition caused by the OS authentication prompt', async () => {
	NativeModules.DeviceAuthentication.authenticate.mockImplementationOnce(async () => {
		mockBackground('inactive');
		mockBackground('active');
		return true;
	});
	render(sensitiveScreens[0][1]);
	await act(async () => {
		fireEvent.press(screen.getByTestId('RecoveryPhraseRevealButton'));
	});
	expect(screen.getByText('one')).toBeTruthy();
});

it('copies the revealed recovery phrase on long press in debug builds', async () => {
	jest.replaceProperty(global as typeof global & { __DEV__: boolean }, '__DEV__', true);
	render(sensitiveScreens[0][1]);
	fireEvent(screen.getByTestId('RecoveryPhraseWords'), 'longPress');
	expect(copyToClipboard).not.toHaveBeenCalled();
	expect(showToast).not.toHaveBeenCalled();
	await act(async () => {
		fireEvent.press(screen.getByTestId('RecoveryPhraseRevealButton'));
	});
	fireEvent(screen.getByTestId('RecoveryPhraseWords'), 'longPress');
	expect(copyToClipboard).toHaveBeenCalledWith(phrase);
	expect(showToast).toHaveBeenCalledWith({
		type: 'info',
		title: 'common.copied',
		description: 'backup.recoveryPhraseCopied',
	});
});

it('does not allow copying the recovery phrase in release builds', async () => {
	jest.replaceProperty(global as typeof global & { __DEV__: boolean }, '__DEV__', false);
	render(sensitiveScreens[0][1]);
	await act(async () => {
		fireEvent.press(screen.getByTestId('RecoveryPhraseRevealButton'));
	});
	const releaseWords = screen.getByTestId('RecoveryPhraseWords');
	expect(releaseWords.props.onLongPress).toBeUndefined();
	expect(releaseWords.props.accessible).toBeUndefined();
	fireEvent(releaseWords, 'longPress');
	expect(copyToClipboard).not.toHaveBeenCalled();
	expect(showToast).not.toHaveBeenCalled();
});

it('loads a recovery phrase only after the reveal challenge, and hides it on background', async () => {
	render(
		<RecoveryPhraseScreen route={{ params: { pubky: 'identity' } } as never} navigation={{} as never} />,
	);
	expect(getPubkySecretKey).not.toHaveBeenCalled();
	expect(screen.queryByText('one')).toBeNull();
	await act(async () => {
		fireEvent.press(screen.getByTestId('RecoveryPhraseRevealButton'));
	});
	expect(NativeModules.DeviceAuthentication.authenticate).toHaveBeenCalledTimes(1);
	expect(screen.getByText('one')).toBeTruthy();
	act(() => {
		mockBackground?.('background');
	});
	expect(screen.queryByText('one')).toBeNull();
	await act(async () => {
		fireEvent.press(screen.getByTestId('RecoveryPhraseRevealButton'));
	});
	expect(NativeModules.DeviceAuthentication.authenticate).toHaveBeenCalledTimes(2);
});

it('offers file backup after authentication when the identity has no recovery phrase', async () => {
	jest.mocked(getPubkySecretKey).mockResolvedValueOnce(ok({ secretKey: 'private-key', mnemonic: '' }));
	const replace = jest.fn();
	render(
		<RecoveryPhraseScreen
			route={{ params: { pubky: 'identity' } } as never}
			navigation={{ replace } as never}
		/>,
	);
	expect(getPubkySecretKey).not.toHaveBeenCalled();
	await act(async () => {
		fireEvent.press(screen.getByTestId('RecoveryPhraseRevealButton'));
	});
	expect(NativeModules.DeviceAuthentication.authenticate).toHaveBeenCalledTimes(1);
	expect(screen.getByText('backup.recoveryPhraseUnavailable')).toBeTruthy();
	expect(screen.queryByTestId('RecoveryPhraseFinishButton')).toBeNull();
	fireEvent.press(screen.getByTestId('RecoveryPhraseFileBackupButton'));
	expect(replace).toHaveBeenCalledWith('BackupFileScreen', { pubky: 'identity' });
	expect(createRecoveryFile).not.toHaveBeenCalled();
	expect(backupPubky).not.toHaveBeenCalled();
});

it('never reveals a recovery phrase after cancelling the OS prompt', async () => {
	NativeModules.DeviceAuthentication.authenticate.mockRejectedValueOnce({ code: 'cancelled' });
	render(
		<RecoveryPhraseScreen route={{ params: { pubky: 'identity' } } as never} navigation={{} as never} />,
	);
	await act(async () => {
		fireEvent.press(screen.getByTestId('RecoveryPhraseRevealButton'));
	});
	expect(getPubkySecretKey).not.toHaveBeenCalled();
	expect(screen.queryByText('one')).toBeNull();
});

it('does not read migration secrets on mount; authenticates again after hiding the QR', async () => {
	render(<MigrateQRCode />);
	expect(getPubkySecretKey).not.toHaveBeenCalled();
	expect(screen.getByTestId('qr-data').props.children).not.toContain('private-key');
	await act(async () => {
		fireEvent.press(screen.getByTestId('MigrateQRCodeRevealButton'));
	});
	expect(screen.getByTestId('qr-data').props.children).toContain('private-key');
	act(() => {
		mockBackground?.('background');
	});
	expect(screen.getByTestId('qr-data').props.children).not.toContain('private-key');
	await act(async () => {
		fireEvent.press(screen.getByTestId('MigrateQRCodeRevealButton'));
	});
	expect(NativeModules.DeviceAuthentication.authenticate).toHaveBeenCalledTimes(2);
});

it('migrates readable identities after authentication and reports skipped identities and the actual QR count', async () => {
	mockPubkyKeys = ['unreadable', 'identity'];
	jest.mocked(getPubkySecretKey).mockResolvedValueOnce(err('missing key'));
	render(<MigrateQRCode />);
	expect(getPubkySecretKey).not.toHaveBeenCalled();
	await act(async () => {
		fireEvent.press(screen.getByTestId('MigrateQRCodeRevealButton'));
	});
	expect(NativeModules.DeviceAuthentication.authenticate).toHaveBeenCalledTimes(1);
	expect(screen.getByTestId('qr-data').props.children).toContain('private-key');
	expect(screen.getByText('settings.migrationKeysSkipped:1')).toBeTruthy();
	expect(screen.getByText('settings.scanDynamicQRDescription:1')).toBeTruthy();
	act(() => mockBackground('background'));
	expect(screen.queryByText('settings.migrationKeysSkipped:1')).toBeNull();
	expect(screen.getByTestId('qr-data').props.children).not.toContain('private-key');
});

it('keeps migration hidden when every secret is unreadable', async () => {
	jest.mocked(getPubkySecretKey).mockResolvedValueOnce(err('missing key'));
	render(<MigrateQRCode />);
	await act(async () => {
		fireEvent.press(screen.getByTestId('MigrateQRCodeRevealButton'));
	});
	expect(screen.getByText('backup.couldNotRetrieveSecretKey')).toBeTruthy();
	expect(screen.getByTestId('MigrateQRCodeRevealButton')).toBeTruthy();
	expect(screen.getByTestId('qr-data').props.children).not.toContain('private-key');
});

it('does not read any migration secrets when authentication is cancelled', async () => {
	NativeModules.DeviceAuthentication.authenticate.mockRejectedValueOnce({ code: 'cancelled' });
	render(<MigrateQRCode />);
	await act(async () => {
		fireEvent.press(screen.getByTestId('MigrateQRCodeRevealButton'));
	});
	expect(getPubkySecretKey).not.toHaveBeenCalled();
	expect(screen.getByTestId('MigrateQRCodeRevealButton')).toBeTruthy();
});

it.each(['backup', 'import'] as const)(
	'covers a visible %s passphrase on iOS and disables the cover when masked or unfocused',
	mode => {
		jest.replaceProperty(Platform, 'OS', 'ios');
		const component = (
			<RecoveryFilePassphraseScreen
				promptPayload={
					mode === 'backup'
						? { mode, pubky: 'identity' }
						: { mode, content: 'encrypted-content', fileName: 'backup.pkarr' }
				}
				sheetId={mode === 'backup' ? 'backup' : 'add-pubky'}
				onImportSuccess={jest.fn()}
			/>
		);
		const { rerender, unmount } = render(component);
		fireEvent.changeText(screen.getByTestId('BackupFilePassphraseInput'), 'private passphrase');
		expect(screen.getByTestId('BackupFilePassphraseInput')).toHaveProp('secureTextEntry', true);
		expect(NativeModules.PrivacyCover.setEnabled).not.toHaveBeenCalled();
		fireEvent.press(screen.getByTestId('BackupFilePassphraseVisibilityButton'));
		expect(screen.getByTestId('BackupFilePassphraseInput')).toHaveProp('secureTextEntry', false);
		expect(NativeModules.PrivacyCover.setEnabled).toHaveBeenLastCalledWith(true);
		mockFocused = false;
		rerender(React.cloneElement(component, { onImportSuccess: jest.fn() }));
		expect(NativeModules.PrivacyCover.setEnabled).toHaveBeenLastCalledWith(false);
		mockFocused = true;
		rerender(React.cloneElement(component, { onImportSuccess: jest.fn() }));
		expect(NativeModules.PrivacyCover.setEnabled).toHaveBeenLastCalledWith(true);
		fireEvent.press(screen.getByTestId('BackupFilePassphraseVisibilityButton'));
		expect(screen.getByTestId('BackupFilePassphraseInput')).toHaveProp('secureTextEntry', true);
		expect(NativeModules.PrivacyCover.setEnabled).toHaveBeenLastCalledWith(false);
		fireEvent.press(screen.getByTestId('BackupFilePassphraseVisibilityButton'));
		unmount();
		expect(NativeModules.PrivacyCover.setEnabled).toHaveBeenLastCalledWith(false);
	},
);

it('does not change Android protection when a backup passphrase is revealed', () => {
	jest.replaceProperty(Platform, 'OS', 'android');
	render(
		<RecoveryFilePassphraseScreen
			promptPayload={{ mode: 'backup', pubky: 'identity' }}
			sheetId="backup"
			onImportSuccess={jest.fn()}
		/>,
	);
	fireEvent.press(screen.getByTestId('BackupFilePassphraseVisibilityButton'));
	expect(NativeModules.PrivacyCover.setEnabled).not.toHaveBeenCalled();
});

it('does not export an encrypted backup when device authentication fails', async () => {
	NativeModules.DeviceAuthentication.authenticate.mockRejectedValueOnce({ code: 'failed' });
	render(
		<RecoveryFilePassphraseScreen
			promptPayload={{ mode: 'backup', pubky: 'identity' }}
			sheetId="backup"
			onImportSuccess={jest.fn()}
		/>,
	);
	fireEvent.changeText(screen.getByTestId('BackupFilePassphraseInput'), 'a long enough password');
	await act(async () => {
		fireEvent.press(screen.getByTestId('BackupFileSubmitButton'));
	});
	expect(getPubkySecretKey).not.toHaveBeenCalled();
	expect(createRecoveryFile).not.toHaveBeenCalled();
	expect(backupPubky).not.toHaveBeenCalled();
});

it('authenticates before creating and exporting an encrypted backup', async () => {
	render(
		<RecoveryFilePassphraseScreen
			promptPayload={{ mode: 'backup', pubky: 'identity' }}
			sheetId="backup"
			onImportSuccess={jest.fn()}
		/>,
	);
	fireEvent.changeText(screen.getByTestId('BackupFilePassphraseInput'), 'a long enough password');
	await act(async () => {
		fireEvent.press(screen.getByTestId('BackupFileSubmitButton'));
	});
	expect(createRecoveryFile).toHaveBeenCalledWith('private-key', 'a long enough password');
	expect(backupPubky).toHaveBeenCalledWith('encrypted-content', 'backup', expect.any(Object));
});

describe('while the stored recovery phrase cannot be read', () => {
	beforeEach(() => {
		jest.mocked(getPubkySecretKey).mockImplementation(async (_, options) =>
			options?.includeMnemonic === false
				? ok({ secretKey: 'private-key', mnemonic: '' })
				: err('unreadable phrase'),
		);
	});

	it('exports an encrypted backup, which holds only the key', async () => {
		render(
			<RecoveryFilePassphraseScreen
				promptPayload={{ mode: 'backup', pubky: 'identity' }}
				sheetId="backup"
				onImportSuccess={jest.fn()}
			/>,
		);
		fireEvent.changeText(screen.getByTestId('BackupFilePassphraseInput'), 'a long enough password');
		await act(async () => fireEvent.press(screen.getByTestId('BackupFileSubmitButton')));
		expect(createRecoveryFile).toHaveBeenCalledWith('private-key', 'a long enough password');
	});

	it('migrates an identity whose QR holds only the key', async () => {
		render(<MigrateQRCode />);
		await act(async () => fireEvent.press(screen.getByTestId('MigrateQRCodeRevealButton')));
		expect(screen.getByTestId('qr-data').props.children).toContain('private-key');
		expect(screen.queryByText('settings.migrationKeysSkipped:1')).toBeNull();
	});

	it.each(['recoveryPhrase', 'unknown'])('does not leave the phrase out of the QR unseen (%s)', async preference => {
		mockBackupPreference = preference;
		render(<MigrateQRCode />);
		await act(async () => fireEvent.press(screen.getByTestId('MigrateQRCodeRevealButton')));
		expect(screen.getByTestId('qr-data').props.children).not.toContain('private-key');
		expect(screen.getByText('backup.couldNotRetrieveSecretKey')).toBeTruthy();
	});

	it('does not show the recovery phrase sheet as if there were none', async () => {
		render(sensitiveScreens[0][1]);
		await act(async () => fireEvent.press(screen.getByTestId('RecoveryPhraseRevealButton')));
		expect(screen.getByText('backup.couldNotRetrieveSecretKey')).toBeTruthy();
		expect(screen.queryByText('backup.recoveryPhraseUnavailable')).toBeNull();
	});
});
