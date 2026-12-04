import React from 'react';
import { act, fireEvent, render } from '@testing-library/react-native';
import { launchImageLibrary } from 'react-native-image-picker';
import RNQRGenerator from 'rn-qr-generator';
import { showToast } from '@synonymdev/react-native-toast';
import QRScannerContent from '../src/components/QRScannerContent';
import { SCAN_COOLDOWN_MS, SCAN_SLOW_WARNING_MS, SCAN_THROTTLE_MS } from '../src/components/Camera/scanGate';

let mockOnBarCodeRead: (data: string) => void = () => {};

jest.mock('../src/components/Camera/Camera.tsx', () => {
	const ReactMock = require('react');
	const { View } = require('react-native');

	return {
		__esModule: true,
		default: ({
			children,
			onBarCodeRead,
		}: {
			children?: React.ReactNode;
			onBarCodeRead: (data: string) => void;
		}) => {
			mockOnBarCodeRead = onBarCodeRead;
			return ReactMock.createElement(View, null, children);
		},
	};
});

jest.mock('../src/components/IconButton.tsx', () => {
	const ReactMock = require('react');
	const { Pressable } = require('react-native');

	return {
		__esModule: true,
		default: ({ disabled, testID, onPress }: { disabled?: boolean; testID?: string; onPress?: () => void }) =>
			ReactMock.createElement(Pressable, {
				disabled,
				testID,
				onPress,
				accessibilityState: { disabled: !!disabled },
			}),
	};
});

jest.mock('../src/components/Button.tsx', () => {
	const ReactMock = require('react');
	const { Pressable } = require('react-native');

	return {
		__esModule: true,
		default: ({ disabled, testID, onPress }: { disabled?: boolean; testID?: string; onPress?: () => void }) =>
			ReactMock.createElement(Pressable, {
				disabled,
				testID,
				onPress,
				accessibilityState: { disabled: !!disabled },
			}),
	};
});
jest.mock('../src/components/MigrationProgressOverlay.tsx', () => ({
	__esModule: true,
	default: () => null,
}));
jest.mock('../src/icons/index.ts', () => ({
	__esModule: true,
	Flashlight: () => null,
	Image: () => null,
	Qrcode: () => null,
}));

jest.mock('react-native-image-picker', () => ({
	__esModule: true,
	launchImageLibrary: jest.fn(),
}));

jest.mock('rn-qr-generator', () => ({
	__esModule: true,
	default: { detect: jest.fn() },
}));

jest.mock('react-i18next', () => ({
	__esModule: true,
	useTranslation: () => ({ t: (key: string) => key }),
}));

jest.mock('@synonymdev/react-native-toast', () => ({
	__esModule: true,
	showToast: jest.fn(),
}));

const launchImageLibraryMock = launchImageLibrary as jest.Mock;
const detectMock = RNQRGenerator.detect as jest.Mock;
const showToastMock = showToast as jest.Mock;

const deferred = (): { promise: Promise<void>; resolve: () => void } => {
	let resolve: () => void = () => {};
	const promise = new Promise<void>(res => {
		resolve = res;
	});
	return { promise, resolve };
};

const renderScanner = (onScan: jest.Mock): ReturnType<typeof render> =>
	render(<QRScannerContent onScan={onScan} onCopyClipboard={jest.fn(async () => {})} />);

describe('QRScannerContent', () => {
	beforeEach(() => {
		jest.clearAllMocks();
		launchImageLibraryMock.mockResolvedValue({ assets: [{ uri: 'file://qr.png' }] });
		detectMock.mockResolvedValue({ values: ['pubkyauth://picked'] });
	});

	it('disables the gallery and paste buttons until a camera scan settles, even past the slow-scan warning', async () => {
		jest.useFakeTimers();
		jest.spyOn(console, 'warn').mockImplementation(() => {});
		const scan = deferred();
		const screen = renderScanner(jest.fn(() => scan.promise));
		const buttons = (): ReturnType<typeof screen.getByTestId>[] => [
			screen.getByTestId('QRScannerGalleryButton'),
			screen.getByTestId('QRScannerPasteButton'),
		];

		buttons().forEach(button => expect(button).toBeEnabled());
		act(() => mockOnBarCodeRead('pubkyauth://camera'));
		act(() => {
			jest.advanceTimersByTime(SCAN_SLOW_WARNING_MS * 2);
		});
		buttons().forEach(button => expect(button).toBeDisabled());

		await act(async () => {
			scan.resolve();
			await scan.promise;
		});
		buttons().forEach(button => expect(button).toBeEnabled());

		jest.restoreAllMocks();
		jest.useRealTimers();
	});

	it('does not handle a code held in view again after a gallery pick that stays open past the cooldown', async () => {
		jest.useFakeTimers();
		const heldFrame = 'pubkyring://migrate?index=0&total=2&key=a';
		const pickedFrame = 'pubkyring://migrate?index=0&total=3&key=b';
		detectMock.mockResolvedValue({ values: [pickedFrame] });
		const picker = deferred();
		launchImageLibraryMock.mockImplementation(async () => {
			await picker.promise;
			return { assets: [{ uri: 'file://qr.png' }] };
		});
		const onScan = jest.fn();
		const screen = renderScanner(onScan);
		const readHeldFrameFor = async (ms: number): Promise<void> => {
			for (let elapsed = 0; elapsed < ms; elapsed += SCAN_THROTTLE_MS) {
				await act(async () => {
					mockOnBarCodeRead(heldFrame);
					jest.advanceTimersByTime(SCAN_THROTTLE_MS);
				});
			}
		};

		await readHeldFrameFor(1000);
		fireEvent.press(screen.getByTestId('QRScannerGalleryButton'));
		// The picker covers the camera for longer than the cooldown; any read meanwhile is dropped.
		await readHeldFrameFor(SCAN_COOLDOWN_MS * 2);
		await act(async () => {
			picker.resolve();
			await picker.promise;
		});
		await readHeldFrameFor(4000);

		expect(onScan.mock.calls).toEqual([[heldFrame], [pickedFrame]]);
		expect(showToastMock).not.toHaveBeenCalled();
		jest.useRealTimers();
	});

	it('shows the gallery error toast when handling a picked code fails', async () => {
		jest.spyOn(console, 'error').mockImplementation(() => {});
		const onScan = jest.fn(() => Promise.reject(new Error('route failed')));
		const screen = renderScanner(onScan);

		await act(async () => {
			fireEvent.press(screen.getByTestId('QRScannerGalleryButton'));
		});

		expect(onScan).toHaveBeenCalledWith('pubkyauth://picked');
		expect(showToastMock).toHaveBeenCalledWith(
			expect.objectContaining({ type: 'error', description: 'scanner.imageDecodeError' }),
		);
		jest.restoreAllMocks();
	});

	it('shows a toast when a pick loses the race with a camera scan that started as the gallery opened', async () => {
		const scan = deferred();
		const onScan = jest.fn(() => scan.promise);
		const screen = renderScanner(onScan);

		// Same tick: the camera scan starts before the gallery button re-renders as disabled.
		await act(async () => {
			mockOnBarCodeRead('pubkyauth://camera');
			fireEvent.press(screen.getByTestId('QRScannerGalleryButton'));
		});

		expect(onScan.mock.calls).toEqual([['pubkyauth://camera']]);
		expect(showToastMock).toHaveBeenCalledWith(
			expect.objectContaining({ type: 'info', title: 'scanner.scanInProgressTitle' }),
		);

		await act(async () => {
			scan.resolve();
			await scan.promise;
		});
	});

	it('handles a picked code once, even if the camera then reads it', async () => {
		const onScan = jest.fn();
		const screen = renderScanner(onScan);

		await act(async () => {
			fireEvent.press(screen.getByTestId('QRScannerGalleryButton'));
		});
		act(() => mockOnBarCodeRead('pubkyauth://picked'));

		expect(onScan.mock.calls).toEqual([['pubkyauth://picked']]);
		expect(showToastMock).not.toHaveBeenCalled();
	});
});
