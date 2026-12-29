import { DeviceEventEmitter, NativeModules } from 'react-native';

export const authLink = NativeModules.PubkyAuthLink as {
	readLink(requestId: string): Promise<string | null>;
	beginApproval(requestId: string): Promise<boolean>;
	endApproval(requestId: string): void;
	complete(requestId: string, openApp: boolean): void;
};

// The main app can still have its own navigation stack and BackHandler listeners mounted.
export const onAuthLinkBack = (requestId: string, onBack: () => void): (() => void) => {
	const subscription = DeviceEventEmitter.addListener('PubkyAuthLinkBack', (id: string) => {
		if (id === requestId) onBack();
	});
	return () => subscription.remove();
};
