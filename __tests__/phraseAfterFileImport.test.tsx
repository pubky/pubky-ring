import React from 'react';
import Keychain from 'react-native-keychain';
import * as NativePubky from '@synonymdev/react-native-pubky';
import { ok } from '@synonymdev/result';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { Provider } from 'react-redux';
import { PubkyDetail } from '../src/components/PubkyDetail/PubkyDetail';
import RecoveryPhraseScreen from '../src/screens/RecoveryPhraseScreen';
import { showSheet } from '../src/sheets/sheetNavigation';
import { store } from '../src/store';
import { importPubky } from '../src/utils/pubky';

jest.mock('immer', () => jest.requireActual('../node_modules/immer/dist/cjs/index.js'));
jest.mock('react-redux', () => jest.requireActual('../node_modules/react-redux/dist/cjs/index.js'));
jest.mock('@synonymdev/react-native-pubky', () => ({
	getHomeserver: jest.fn(),
	getPublicKeyFromSecretKey: jest.fn(),
	mnemonicPhraseToKeypair: jest.fn(),
}));
jest.mock('@synonymdev/react-native-toast', () => ({ showToast: jest.fn() }));
jest.mock('uuid', () => ({ v5: (secret: string) => secret }));
jest.mock('react-native-keychain', () => ({
	__esModule: true,
	default: {
		ACCESSIBLE: {},
		getAllGenericPasswordServices: jest.fn(async () => []),
		getGenericPassword: jest.fn(),
		setGenericPassword: jest.fn(),
		resetGenericPassword: jest.fn(),
	},
}));
jest.mock('../src/store', () => {
	const { configureStore } = require('@reduxjs/toolkit');
	return {
		store: configureStore({
			reducer: {
				pubky: require('../src/store/slices/pubkysSlice').default,
				settings: require('../src/store/slices/settingsSlice').default,
			},
		}),
	};
});
jest.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
jest.mock('../src/i18n', () => ({ __esModule: true, default: { t: (key: string) => key } }));
jest.mock('../src/sheets/sheetNavigation.tsx', () => ({ showSheet: jest.fn(), hideSheet: jest.fn() }));
jest.mock('../src/utils/deviceAuth', () => ({
	...jest.requireActual('../src/utils/deviceAuth'),
	requireDeviceAuthentication: jest.fn(async () => undefined),
}));
jest.mock('../src/utils/dispatch.ts', () => ({ restoreDispatch: jest.fn(async () => undefined) }));
jest.mock('../src/utils/manageInRing.ts', () => ({ manageInRing: jest.fn() }));
jest.mock('../src/utils/sharedPubky.ts', () => ({ publishOwnedPubky: jest.fn(async () => undefined) }));
jest.mock('../src/utils/helpers', () => ({
	checkNetworkConnection: jest.fn(async () => true),
	isSmallScreen: () => true,
	shareData: jest.fn(),
}));
jest.mock('../src/utils/clipboard', () => ({ copyToClipboard: jest.fn() }));
jest.mock('../src/utils/secureWindow', () => ({ setSecureWindow: jest.fn() }));
jest.mock('../src/hooks/usePrivacyCover', () => ({ usePrivacyCover: jest.fn() }));
jest.mock('../src/hooks/usePubkyManagement', () => ({ usePubkyManagement: () => ({}) }));
jest.mock('../src/components/AppHeader.tsx', () => ({ HEADER_HEIGHT: 56 }));
jest.mock('../src/components/SafeAreaInset.tsx', () => () => null);
jest.mock('../src/components/PubkyProfile.tsx', () => () => null);
jest.mock('../src/components/PubkyCard', () => () => null);
jest.mock('../src/components/PubkyDetail/AuthorizedGrantList.tsx', () => () => null);
jest.mock('../src/components/BlurView', () => () => null);
jest.mock('../src/components/Sheet', () => ({ SheetScreen: require('react-native').View }));
jest.mock('../src/components/Button', () => require('react-native').Pressable);
jest.mock('../src/theme/components', () => ({ ThemedView: require('react-native').View }));
jest.mock('../src/theme/typography', () => {
	const { Text } = require('react-native');
	return { TextBaseM: Text, TextSmM: Text, TextSmB: Text };
});
jest.mock('../src/icons/index.ts', () => ({}));

const PUBKY = 'y'.repeat(52);
const SECRET = 'a'.repeat(64);
const PHRASE = 'one two three four five six seven eight nine ten eleven twelve';

it("shows the phrase as the pubky's backup after an import from its file", async () => {
	const kept = new Map<string, string>();
	const keychain = jest.mocked(Keychain);
	keychain.getGenericPassword.mockImplementation(async options => {
		const service = options?.service ?? '';
		const password = kept.get(service);
		return password ? { service, username: service, password, storage: 'keychain' as never } : false;
	});
	keychain.setGenericPassword.mockImplementation(async (service, password) => {
		kept.set(service, password);
		return { service, storage: 'keychain' as never };
	});
	keychain.resetGenericPassword.mockImplementation(async options => {
		kept.delete(options?.service ?? '');
		return true;
	});
	const native = jest.mocked(NativePubky);
	const keypair = { secret_key: SECRET, public_key: PUBKY, uri: '' };
	native.getPublicKeyFromSecretKey.mockResolvedValue(ok(keypair) as never);
	native.mnemonicPhraseToKeypair.mockResolvedValue(ok({ ...keypair, mnemonic: PHRASE }) as never);
	native.getHomeserver.mockResolvedValue(ok(''));

	for (const mnemonic of [PHRASE, '']) {
		expect((await importPubky({ secretKey: SECRET, mnemonic, dispatch: store.dispatch })).isOk()).toBe(true);
	}
	const { rerender } = render(
		<Provider store={store}>
			<PubkyDetail
				pubkyData={{ ...store.getState().pubky.pubkys[PUBKY], pubky: PUBKY }}
				onQRPress={jest.fn()}
			/>
		</Provider>,
	);
	await act(async () => fireEvent.press(screen.getByTestId('PubkyDetailBackupButton')));
	const sheet = { screen: 'RecoveryPhraseScreen', params: { pubky: PUBKY } };
	expect(showSheet).toHaveBeenCalledWith('backup', sheet);

	rerender(
		<Provider store={store}>
			<RecoveryPhraseScreen route={{ params: sheet.params } as never} navigation={{} as never} />
		</Provider>,
	);
	await act(async () => fireEvent.press(screen.getByTestId('RecoveryPhraseRevealButton')));
	expect(screen.queryByText('backup.recoveryPhraseUnavailable')).toBeNull();
	PHRASE.split(' ').forEach(word => expect(screen.getByText(word)).toBeTruthy());
});
