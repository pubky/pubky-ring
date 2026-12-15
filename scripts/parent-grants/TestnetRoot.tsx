import React, { useEffect, useState } from 'react';
import { LogBox, Platform, Text } from 'react-native';
import { configureClient } from '@synonymdev/react-native-pubky';
import Root from '../../Root';

// Keep the debug overlay from covering controls when we intentionally submit an invalid request.
LogBox.ignoreAllLogs();
const configured = configureClient({ testnetHost: Platform.OS === 'android' ? '10.0.2.2' : '127.0.0.1' });

export default function TestnetRoot(): React.ReactElement | null {
	const [ready, setReady] = useState(false);
	const [error, setError] = useState('');
	useEffect(() => {
		configured.then(result => (result.isErr() ? setError(result.error.message) : setReady(true)));
	}, []);
	if (error) return <Text>{error}</Text>;
	return ready ? <Root /> : null;
}
