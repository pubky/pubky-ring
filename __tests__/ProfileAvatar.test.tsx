import React from 'react';
import { Image } from 'react-native';
import { fireEvent, render, screen } from '@testing-library/react-native';

jest.mock('immer', () => jest.requireActual('../node_modules/immer/dist/cjs/index.js'));

const mockDispatch = jest.fn();
let mockStoredName: string | undefined;
let mockStoredImage = '';
let mockSignedUp = false;
let mockSourceApp: string | undefined = 'Bitkit';
let mockHasStoredPubky = true;
let mockIsOnline = true;
let mockExternalAvatarUri = '';

const mockRefreshProfileAvatar = jest.fn((..._args: unknown[]) => Promise.resolve(''));
const mockInvalidateCachedProfileAvatar = jest.fn((..._args: unknown[]) => Promise.resolve());

jest.mock('react-redux', () => ({
	useDispatch: () => mockDispatch,
	useSelector: (selector: (state: unknown) => unknown) => selector({ settings: { isOnline: mockIsOnline } }),
}));
jest.mock('../src/store/selectors/pubkySelectors.ts', () => ({
	getPubky: () =>
		mockHasStoredPubky
			? { name: mockStoredName, sourceApp: mockSourceApp, signedUp: mockSignedUp }
			: undefined,
	getPubkyImage: () => mockStoredImage,
}));
jest.mock('../src/utils/profileAvatar.ts', () => ({
	getExternalAvatarUri: () => mockExternalAvatarUri,
	subscribeExternalAvatars: () => () => undefined,
	refreshProfileAvatar: (...args: unknown[]) => mockRefreshProfileAvatar(...args),
	invalidateCachedProfileAvatar: (...args: unknown[]) => mockInvalidateCachedProfileAvatar(...args),
}));
jest.mock('react-native-facehash', () => ({
	Facehash: ({ onRenderMouth }: { onRenderMouth: () => React.ReactNode }) =>
		require('react').createElement(
			require('react-native').View,
			{ testID: 'FacehashAvatar' },
			onRenderMouth(),
		),
}));

import ProfileAvatar from '../src/components/ProfileAvatar';

beforeEach(() => {
	jest.clearAllMocks();
	mockStoredName = undefined;
	mockStoredImage = '';
	mockSignedUp = false;
	mockSourceApp = 'Bitkit';
	mockHasStoredPubky = true;
	mockIsOnline = true;
	mockExternalAvatarUri = '';
});

it.each(['pubky #1 (Bitkit)', 'pubky #12 (Bitkit)', 'pubky #2'])(
	'uses the key initial for %s with both full and truncated display names',
	storedName => {
		mockStoredName = storedName;
		const { rerender } = render(<ProfileAvatar pubky="arfs4-public-key" name={storedName} />);
		expect(screen.getByText('A')).toBeTruthy();
		rerender(<ProfileAvatar pubky="arfs4-public-key" name="pubky #1...(Bitkit)" />);
		expect(screen.getByText('A')).toBeTruthy();
		expect(screen.queryByText('P')).toBeNull();
	},
);

it('uses the stored custom name for its initial', () => {
	mockStoredName = 'Alice';
	render(<ProfileAvatar pubky="barfs-public-key" name="Alice" />);
	expect(screen.getByText('A')).toBeTruthy();
	// A label the default allocator never produces counts as a custom name.
	mockStoredName = 'pubky #09';
	render(<ProfileAvatar pubky="barfs-public-key" name="pubky #09" />);
	expect(screen.getByText('P')).toBeTruthy();
});

it('uses the supplied name for an identity not stored in Ring', () => {
	mockHasStoredPubky = false;
	render(<ProfileAvatar pubky="barfs-public-key" name="Carol" external />);
	expect(screen.getByText('C')).toBeTruthy();
});

it('renders the cached local image with circular styling when available', () => {
	mockStoredName = 'Alice';
	mockStoredImage = 'file:///mock-caches/pubky-avatars/alice-hash.jpg';
	mockSignedUp = true;

	const { UNSAFE_getByType } = render(<ProfileAvatar pubky="alice-key" size={48} />);
	const image = UNSAFE_getByType(Image);
	expect(image.props.source).toEqual({ uri: mockStoredImage });
	expect(image.props.style).toEqual({ width: 48, height: 48, borderRadius: 24 });
	expect(image.props.resizeMode).toBe('cover');
	expect(screen.queryByTestId('FacehashAvatar')).toBeNull();
});

it('falls back immediately to Facehash and invalidates cache when the local image fails to load', () => {
	mockStoredName = 'Alice';
	mockStoredImage = 'file:///mock-caches/pubky-avatars/alice-missing.jpg';
	mockSignedUp = true;

	const { UNSAFE_getByType } = render(<ProfileAvatar pubky="alice-key" size={48} />);
	const image = UNSAFE_getByType(Image);
	fireEvent(image, 'error');

	expect(screen.getByTestId('FacehashAvatar')).toBeTruthy();
	expect(screen.getByText('A')).toBeTruthy();
	expect(mockInvalidateCachedProfileAvatar).toHaveBeenCalledWith({
		pubky: 'alice-key',
		failedUri: mockStoredImage,
		dispatch: mockDispatch,
		external: false,
	});
});

it('renders the cached external avatar for an unadopted Bitkit pubky', () => {
	mockHasStoredPubky = false;
	mockExternalAvatarUri = 'file:///mock-caches/pubky-avatars/bitkit-hash.png';

	const { UNSAFE_getByType } = render(<ProfileAvatar pubky="bitkit-key" name="Bitkit" size={48} external />);
	const image = UNSAFE_getByType(Image);
	expect(image.props.source).toEqual({ uri: mockExternalAvatarUri });
	expect(mockRefreshProfileAvatar).toHaveBeenCalledWith({
		pubky: 'bitkit-key',
		dispatch: mockDispatch,
		external: true,
	});
});

it('makes no network refresh call for a stored pubky that is not signed up', () => {
	mockSignedUp = false;
	render(<ProfileAvatar pubky="unsigned-key" />);
	expect(mockRefreshProfileAvatar).not.toHaveBeenCalled();
});

it('makes no network refresh call when the device is offline', () => {
	mockSignedUp = true;
	mockIsOnline = false;
	render(<ProfileAvatar pubky="signed-up-key" />);
	expect(mockRefreshProfileAvatar).not.toHaveBeenCalled();
});

it('triggers a background refresh for a signed-up pubky when online', () => {
	mockSignedUp = true;
	mockIsOnline = true;
	render(<ProfileAvatar pubky="pk:signed-up-key" />);
	expect(mockRefreshProfileAvatar).toHaveBeenCalledWith({
		pubky: 'signed-up-key',
		dispatch: mockDispatch,
		external: false,
	});
});
