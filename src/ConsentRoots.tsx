import React, { ReactElement, useLayoutEffect } from 'react';
import { Provider } from 'react-redux';
import { PersistGate } from 'redux-persist/integration/react';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { ThemeProvider } from 'styled-components/native';
import { store, persistor } from './store';
import { darkTheme } from './theme';
import PasskeyConsent from './screens/PasskeyConsent.tsx';
import type { PasskeyRequestProps } from './passkey/request';
import AuthLink from './authLink/AuthLink';
import { noteConsentSheet } from './utils/consentSheet';
import './i18n';
import './theme/toast';

const rootStyle = { flex: 1 } as const;

// Ring's sheets are dark only, whatever the system or theme setting says.
const ConsentRoot = ({ children }: { children: ReactElement }): ReactElement => {
	// From the first commit, before the link or request is read, until Android takes the surface down.
	useLayoutEffect(noteConsentSheet, []);
	return (
		<Provider store={store}>
			<PersistGate loading={null} persistor={persistor}>
				<GestureHandlerRootView style={rootStyle}>
					<ThemeProvider theme={darkTheme}>
						<SafeAreaProvider>{children}</SafeAreaProvider>
					</ThemeProvider>
				</GestureHandlerRootView>
			</PersistGate>
		</Provider>
	);
};

export const PasskeyConsentRoot = (props: PasskeyRequestProps): ReactElement => (
	<ConsentRoot>
		<PasskeyConsent {...props} />
	</ConsentRoot>
);

export const AuthLinkRoot = ({ requestId }: { requestId: string }): ReactElement => (
	<ConsentRoot>
		<AuthLink requestId={requestId} />
	</ConsentRoot>
);
