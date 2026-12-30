import { DeviceEventEmitter, NativeModules } from 'react-native';

export const authLink = NativeModules.PubkyAuthLink as {
	takePendingLink(): Promise<string | null>;
	readLink(requestId: string): Promise<string | null>;
	beginApproval(requestId: string): Promise<boolean>;
	endApproval(requestId: string): void;
	complete(requestId: string, openApp: boolean): void;
	isConsentSheetInFront(): boolean;
};

export const onAppLink = (handleLink: (url: string) => Promise<void>): (() => void) => {
	const readLink = async (): Promise<void> => {
		try {
			const url = await authLink.takePendingLink();
			if (url) await handleLink(url);
		} catch {
			console.error('Failed to handle pending app link');
		}
	};
	// Subscribe first so a resume during mount cannot strand the pending link.
	const subscription = DeviceEventEmitter.addListener('PubkyAppLinkReady', readLink);
	readLink();
	return () => subscription.remove();
};

// The main app can still have its own navigation stack and BackHandler listeners mounted.
export const onAuthLinkBack = (requestId: string, onBack: () => void): (() => void) => {
	const subscription = DeviceEventEmitter.addListener('PubkyAuthLinkBack', (id: string) => {
		if (id === requestId) onBack();
	});
	return () => subscription.remove();
};
