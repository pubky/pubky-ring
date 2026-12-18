import { memo, ReactElement, useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { Image, Text } from 'react-native';
import { Facehash } from 'react-native-facehash';
import { useDispatch, useSelector } from 'react-redux';
import { getPubky, getPubkyImage } from '../store/selectors/pubkySelectors.ts';
import { getIsOnline } from '../store/selectors/settingsSelectors.ts';
import { RootState } from '../types';
import { accentColors } from '../theme';
import { isDefaultPubkyName } from '../utils/pubkyNames.ts';
import {
	getExternalAvatarUri,
	invalidateCachedProfileAvatar,
	refreshProfileAvatar,
	subscribeExternalAvatars,
} from '../utils/profileAvatar.ts';

/**
 * Shared palette used when generating Facehash avatars for profiles without an image.
 * The selected color remains deterministic per seed.
 */
export const FACEHASH_AVATAR_COLORS = ['#00FF5D', '#00F0FF', '#004BFF', '#FC00FF', '#FF0000', '#FF9900'];

// Bitkit-owned pubkys always use the Bitkit brand color.
const EXTERNAL_AVATAR_COLORS = [accentColors.orange];

interface ProfileAvatarProps {
	pubky: string;
	name?: string;
	size?: number;
	// Set for Bitkit pubkys that are not adopted yet and so are not in the store.
	external?: boolean;
}

const resolveFallbackSeed = (pubky: string): string => {
	const publicKey = pubky.startsWith('pk:') ? pubky.slice(3) : pubky;
	return publicKey.trim();
};

const resolveFallbackInitial = (name: string | undefined, seed: string): string => {
	const displayName = name?.trim();
	const isDefaultName = isDefaultPubkyName(displayName, true);
	if (displayName && !isDefaultName) {
		return displayName.charAt(0).toUpperCase();
	}

	return seed.trim().charAt(0).toUpperCase();
};

const ProfileAvatar = ({ pubky, name, size = 32, external = false }: ProfileAvatarProps): ReactElement => {
	const dispatch = useDispatch();
	const fallbackSeed = useMemo(() => resolveFallbackSeed(pubky), [pubky]);
	const storedPubky = useSelector(
		(state: RootState) =>
			getPubky(state, pubky) ?? getPubky(state, fallbackSeed) ?? getPubky(state, `pk:${fallbackSeed}`),
	);
	const storedImageUri = useSelector(
		(state: RootState) =>
			getPubkyImage(state, pubky) ||
			getPubkyImage(state, fallbackSeed) ||
			getPubkyImage(state, `pk:${fallbackSeed}`),
	);
	const isOnline = useSelector(getIsOnline);
	const externalImageUri = useSyncExternalStore(
		subscribeExternalAvatars,
		() => (external ? getExternalAvatarUri(fallbackSeed) : ''),
		() => '',
	);
	const imageUri = storedImageUri || (external ? externalImageUri : '');
	const [failedUri, setFailedUri] = useState<string | null>(null);
	const hasStoredPubky = Boolean(storedPubky);
	const isExternal = external || !!storedPubky?.sourceApp;
	const isSignedUp = Boolean(storedPubky?.signedUp);
	const shouldFetch = isSignedUp || external;
	const storedName = storedPubky?.name;
	const fallbackInitial = useMemo(
		() => resolveFallbackInitial(storedName ?? name, fallbackSeed),
		[storedName, name, fallbackSeed],
	);

	useEffect(() => {
		if (!shouldFetch || !isOnline || !fallbackSeed) {
			return;
		}
		refreshProfileAvatar({
			pubky: fallbackSeed,
			dispatch,
			external: external && !hasStoredPubky,
		}).then();
	}, [dispatch, external, fallbackSeed, hasStoredPubky, isOnline, shouldFetch]);

	const handleImageError = useCallback(() => {
		if (!imageUri) {
			return;
		}
		setFailedUri(imageUri);
		invalidateCachedProfileAvatar({
			pubky: fallbackSeed,
			failedUri: imageUri,
			dispatch,
			external: external && !hasStoredPubky,
		}).then();
	}, [dispatch, external, fallbackSeed, hasStoredPubky, imageUri]);

	const imageStyle = useMemo(
		() => ({
			width: size,
			height: size,
			borderRadius: size / 2,
		}),
		[size],
	);
	const initialStyle = useMemo(
		() => ({
			color: '#050505',
			fontSize: size * 0.26,
			fontWeight: '500' as const,
			lineHeight: size * 0.26,
		}),
		[size],
	);
	const renderMouth = useCallback(
		() => <Text style={initialStyle}>{fallbackInitial}</Text>,
		[fallbackInitial, initialStyle],
	);

	if (imageUri && failedUri !== imageUri) {
		return (
			<Image source={{ uri: imageUri }} style={imageStyle} resizeMode="cover" onError={handleImageError} />
		);
	}

	return (
		<Facehash
			colors={isExternal ? EXTERNAL_AVATAR_COLORS : FACEHASH_AVATAR_COLORS}
			enableBlink
			name={fallbackSeed}
			showInitial={false}
			size={size}
			onRenderMouth={renderMouth}
		/>
	);
};

export default memo(ProfileAvatar);
