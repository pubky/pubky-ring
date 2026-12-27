import React, { memo, ReactElement, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Image, ScrollView, StyleSheet, View } from 'react-native';
import type { NativeStackScreenProps } from '@react-navigation/native-stack';
import { useTranslation } from 'react-i18next';
import { showToast, type TwoLineToastOptions } from '../utils/toast';
import Button from '../components/Button.tsx';
import Card from '../components/Card.tsx';
import GrantClientId from '../components/GrantClientId';
import Sheet from '../components/Sheet.tsx';
import { Key } from '../icons/index.ts';
import type { RootStackParamList } from '../navigation/types.ts';
import { useTypedNavigation } from '../navigation/hooks.ts';
import { ThemedView } from '../theme/components.ts';
import { TextBaseM, TextSmM } from '../theme/typography.ts';
import {
	listAuthorizedGrants,
	paykitEnrolledApps,
	revokeAuthorizedGrant,
	revokeDispatchEnrollments,
	type PaykitRevocation,
} from '../utils/pubky.ts';
import { escapeGrantText, getGrantSubtitle } from '../utils/sessionDisplay.ts';
import { hideSheet } from './sheetNavigation.tsx';
import { useDispatch, useSelector, useStore } from 'react-redux';
import type { RootState } from '../types';
import type { GrantInfo } from '../types/pubky.ts';
import { getAuthorizedGrantsEntry } from '../store/selectors/authorizedGrantsSelectors';
import { LONG_TOAST_MS } from '../utils/constants.ts';
import { getErrorMessage } from '../utils/errorHandler';
import { removeAuthorizedGrant, type AuthorizedGrantsEntry } from '../store/slices/authorizedGrantsSlice.ts';
import { refreshAuthorizedGrants } from '../utils/authorizedGrants.ts';
import { holdMessages, knownDispatchApps, leftAtDispatch, noteOutdatedTold } from '../utils/dispatch.ts';
import { isPaykitOnly, sameAppGrants } from '../utils/grantOrder.ts';

/**
 * What the sheet found about Paykit: the enrolled apps it revokes, and the enrolled ones that keep Paykit
 * because another grant uses their ID, each with those of them it names. Undefined when Ring can't tell.
 */
type PaykitCheck = {
	enrolled?: string[];
	named?: string[];
	shared?: string[];
	sharedNamed?: string[];
};

/** The apps in `ids` enrolled in Paykit on this device, or undefined when Ring can't tell. */
const readEnrolled = async (pubky: string, ids: string[]): Promise<string[] | undefined> =>
	ids.length === 0
		? []
		: paykitEnrolledApps(pubky, ids)
				.then(res => (res.isOk() ? res.value : undefined))
				.catch(() => undefined);

const readPaykit = async (
	pubky: string,
	going: string[],
	staying: string[],
	grants: GrantInfo[],
): Promise<PaykitCheck> => {
	const [enrolled, shared] = await Promise.all([readEnrolled(pubky, going), readEnrolled(pubky, staying)]);
	const known = async (ids: string[] | undefined): Promise<string[] | undefined> =>
		ids?.length ? knownDispatchApps(ids, pubky, grants).catch(() => []) : ids;
	return { enrolled, named: await known(enrolled), shared, sharedNamed: await known(shared) };
};

/**
 * Whether Ring can tell which of the apps have Paykit, those that keep it too. It can't when it couldn't
 * read that, nor while it finds one enrolled that it can't name.
 */
const isSure = ({ enrolled, named, shared, sharedNamed }: PaykitCheck): boolean =>
	!!enrolled?.every(id => named?.includes(id)) && !!shared?.every(id => sharedNamed?.includes(id));

/** Whether an app going was found enrolled that Ring can't name. Confirming may take its Paykit access. */
const mayGoUnnamed = ({ enrolled, named }: PaykitCheck): boolean =>
	!!enrolled?.some(id => !named?.includes(id));

const hasOther = (ids: string[] = [], than: string[] = []): boolean => ids.some(id => !than.includes(id));

/**
 * Whether what Ring reads now differs from what the sheet said, so that the user confirms again: another
 * app keeps Paykit, Ring can no longer tell for one, one loses it that it couldn't tell for, or
 * confirming may now take the access of one that it still can't name, or no longer does. An app going
 * that enrolled since then, while Ring could tell, goes with the others. For a grant with nothing but
 * Paykit the sheet never says that Ring can't tell, as only its Paykit access can go.
 */
const saysOtherwise = (now: PaykitCheck, shown: PaykitCheck, isOnlyPaykit: boolean): boolean => {
	if (hasOther(now.sharedNamed, shown.sharedNamed)) return true;
	if (!isSure(shown) && hasOther(now.named, shown.named)) return true;
	if (isSure(now) || isOnlyPaykit) return false;
	return (
		isSure(shown) ||
		mayGoUnnamed(now) !== mayGoUnnamed(shown) ||
		hasOther(shown.named, now.named) ||
		hasOther(shown.sharedNamed, now.sharedNamed)
	);
};

/** What the user hears of the Paykit access: also that Ring can't tell whether some of it is left. */
type PaykitOutcome = PaykitRevocation | 'unknown';

// The apps whose revocation is under way. It goes on when its sheet closes, so opening that again starts
// no second. Nor does another grant with the same client ID: each would leave Paykit to the other.
const revoking = new Set<string>();

const grantIds = (entry: AuthorizedGrantsEntry, without: string[] = []): string =>
	entry.grants
		.map(item => item.grant_id)
		.filter(id => !without.includes(id))
		.sort()
		.join('\n');

const hasGrant = (entry: AuthorizedGrantsEntry, sessionId: string, grantId: string): boolean =>
	entry.status === 'success' &&
	entry.sessionId === sessionId &&
	entry.grants.some(item => item.grant_id === grantId);

const RevokeGrantSheet = ({
	route,
}: NativeStackScreenProps<RootStackParamList, 'RevokeGrantSheet'>): ReactElement => {
	const { t } = useTranslation();
	const dispatch = useDispatch();
	const store = useStore<RootState>();
	const navigation = useTypedNavigation();
	const { pubky, sessionId, grant } = route.params;
	const [isRevoking, setIsRevoking] = useState(false);
	const [failure, setFailure] = useState('');
	const closed = useRef(false);
	useEffect(() => {
		closed.current = false;
		return () => {
			closed.current = true;
		};
	}, []);
	const entry = useSelector((state: RootState) => getAuthorizedGrantsEntry(state, pubky));
	const canRevoke = hasGrant(entry, sessionId, grant.grant_id);
	const isParent = grant.kind === 'parent';
	const message = isParent
		? 'grants.revokeParent'
		: grant.kind === 'child'
			? 'grants.revokeChild'
			: 'grants.revokeConfirm';
	const children = useMemo(
		() =>
			isParent && canRevoke
				? entry.grants.filter(child => child.kind === 'child' && child.parent_id === grant.grant_id)
				: [],
		[canRevoke, entry, grant.grant_id, isParent],
	);
	// Every grant its row stands for, the shown one last: while it is left, the user can try again.
	const going = useMemo(
		() => [
			...sameAppGrants(entry.grants, grant)
				.map(item => item.grant_id)
				.filter(id => id !== grant.grant_id),
			grant.grant_id,
		],
		[entry, grant],
	);
	// Paykit enrollments are kept by client ID, which apps report themselves: one another
	// remaining grant still uses keeps its Paykit access.
	const [clientIds, sharedIds] = useMemo(() => {
		const revoked = new Set([...going, ...children.map(child => child.grant_id)]);
		const kept = new Set(
			entry.status === 'success'
				? entry.grants.filter(item => !revoked.has(item.grant_id)).map(item => item.client_id)
				: [],
		);
		const ids = [grant.client_id, ...children.map(child => child.client_id)];
		return [ids.filter(id => !kept.has(id)), ids.filter(id => kept.has(id))];
	}, [children, entry, going, grant.client_id]);
	// Revoking Paykit can't be undone: the app enrolls again only with new keys.
	// Unknown until checked for these apps: confirming waits, so the warning is never skipped.
	const checkKey = `${pubky}\n${clientIds.join('\n')}\n\n${sharedIds.join('\n')}`;
	const [checked, setChecked] = useState<PaykitCheck & { key: string }>();
	const paykit = checked?.key === checkKey ? checked : undefined;
	useEffect(() => {
		let active = true;
		readPaykit(pubky, clientIds, sharedIds, entry.grants).then(found => {
			if (active) setChecked({ key: checkKey, ...found });
		});
		return () => {
			active = false;
		};
	}, [checkKey, clientIds, entry.grants, pubky, sharedIds]);
	const isUnsure = !!paykit && !isSure(paykit) && !isPaykitOnly(grant);
	const unavailableMessage = entry.status === 'loading' ? 'grants.loading' : 'grants.listChanged';

	const closeSheet = useCallback((): void => {
		hideSheet('revoke-grant');
	}, []);

	const revoke = useCallback(async (): Promise<void> => {
		if (!canRevoke) return;
		const running = [...clientIds, ...sharedIds].map(id => `${pubky}\n${id}`);
		if (running.some(app => revoking.has(app))) {
			setFailure(t('grants.revokeInProgress'));
			return;
		}
		running.forEach(app => revoking.add(app));
		// A run can find out meanwhile why an approval ended, and says so only once.
		const releaseMessages = holdMessages();
		const currentEntry = (): AuthorizedGrantsEntry => getAuthorizedGrantsEntry(store.getState(), pubky);
		// Before submission the list must still hold what the user reviewed. The screen behind loads it
		// again once this sheet closes, which changes nothing by itself, nor does what went meanwhile. Nor
		// does another app that had nothing but Paykit, and left by itself.
		const revoked: string[] = [];
		const others = entry.grants
			.filter(item => isPaykitOnly(item) && item.grant_id !== grant.grant_id)
			.map(item => item.grant_id);
		const isCurrent = (): boolean =>
			currentEntry().sessionId === sessionId &&
			grantIds(currentEntry(), [...others, ...revoked]) === grantIds(entry, [...others, ...revoked]);
		const removeRevoked = (): void =>
			revoked.forEach(grantId => dispatch(removeAuthorizedGrant({ pubky, grantId })));
		let paykitState: PaykitOutcome = 'later';
		setIsRevoking(true);
		setFailure('');
		try {
			// An app this device enrolled in Paykit loses its payment permissions first: its
			// Dispatch certificate stays valid after the Homeserver grant goes.
			if (!isCurrent() || !paykit) throw new Error(t('grants.listChanged'));
			// Read once more, and revoked exactly as read. One of the apps going that enrolled since the
			// sheet checked goes with them. The user first sees an app that stays, and whether Ring can
			// check the ones going, if that changed: when it can't, the sheet says that their Paykit stays.
			const found = await readPaykit(pubky, clientIds, sharedIds, entry.grants);
			const { enrolled, shared } = found;
			if (saysOtherwise(found, paykit, isPaykitOnly(grant))) {
				setChecked({ ...paykit, ...found });
				throw new Error(t(closed.current ? 'grants.listChanged' : 'grants.revokePaykitChanged'));
			}
			if (enrolled?.length || shared?.length) {
				// Which grants share a client ID is read from the Homeserver, not only the list on
				// screen: one the list missed would lose its Paykit access too, and one that is gone
				// already would leave it to the app.
				const server = await listAuthorizedGrants({ pubky, dispatch });
				if (server.isErr()) throw server.error;
				const listed = server.value;
				const listedIds = listed.grants
					.map(item => item.grant_id)
					.sort()
					.join('\n');
				const unlisted = entry.grants.filter(isPaykitOnly).map(item => item.grant_id);
				if (listed.sessionId !== sessionId || listedIds !== grantIds(entry, unlisted)) {
					refreshAuthorizedGrants({ pubky, dispatch, forceReload: true });
					throw new Error(t('grants.listChanged'));
				}
			}
			// Paykit is all this app has: without it nothing would be revoked.
			if (!enrolled && isPaykitOnly(grant)) throw new Error(t('grants.revokeTryAgain'));
			if (!isCurrent()) throw new Error(t('grants.listChanged'));
			const revokedPaykit = await revokeDispatchEnrollments({ pubky, clientIds: enrolled ?? [], isCurrent });
			if (revokedPaykit.isErr()) throw revokedPaykit.error;
			paykitState = revokedPaykit.value;
			if (isPaykitOnly(grant)) {
				if (paykitState === 'later') throw new Error(t('grants.revokeLaterPaykitOnly'));
				if (paykitState === 'clock') throw new Error(t('auth.dispatchPending.clock'));
				if (paykitState === 'outdated') {
					noteOutdatedTold(pubky);
					throw new Error(t('auth.dispatchOutdated'));
				}
			}
			for (const grantId of going) {
				if (!isPaykitOnly(grant)) {
					const result = await revokeAuthorizedGrant({ pubky, sessionId, grantId, isCurrent });
					if (result.isErr()) throw result.error;
				}
				revoked.push(grantId);
			}
			const gone = [...going, ...children.map(child => child.grant_id)];
			if (paykitState === 'done') {
				const known = [...(found.named ?? []), ...(found.sharedNamed ?? [])];
				paykitState = (await leftAtDispatch(gone, pubky, entry.grants, known)) ?? 'done';
			}
			// Revoked, whatever a refresh meanwhile lists. Another session has its own list.
			if (currentEntry().sessionId !== sessionId) throw new Error(t('grants.listChanged'));
		} catch (error) {
			const reason = getErrorMessage(error, t('grants.revokeFailed'));
			if (currentEntry().sessionId === sessionId) removeRevoked();
			// The toast has a title that says what failed, the sheet hasn't.
			const isBare = reason === t('grants.revokeTryAgain');
			setFailure(isBare ? `${t('grants.revokeFailed')}. ${reason}` : reason);
			const toast: TwoLineToastOptions | undefined = closed.current
				? { type: 'error', title: t('grants.revokeFailed'), description: reason }
				: undefined;
			if (toast) showToast(toast);
			releaseMessages(toast);
			return;
		} finally {
			running.forEach(app => revoking.delete(app));
			setIsRevoking(false);
		}

		removeRevoked();
		refreshAuthorizedGrants({ pubky, dispatch, forceReload: true });
		if (navigation.isFocused()) navigation.pop(2);
		const told: Record<PaykitOutcome, TwoLineToastOptions> = {
			done: { type: 'success', title: t('grants.revoked'), description: t('grants.revokedDescription') },
			later: {
				type: 'error',
				title: t('grants.notFullyRevoked'),
				description: t('grants.revokeLater'),
				durationMs: LONG_TOAST_MS,
			},
			elsewhere: {
				type: 'error',
				title: t('grants.notFullyRevoked'),
				description: t('grants.revokeElsewhere'),
				durationMs: LONG_TOAST_MS,
			},
			unknown: {
				type: 'error',
				title: t('grants.notFullyRevoked'),
				description: t('grants.revokePaykitUnknown'),
				durationMs: LONG_TOAST_MS,
			},
			clock: {
				type: 'error',
				title: t('grants.notFullyRevoked'),
				description: t('auth.dispatchPending.clock'),
			},
			outdated: { type: 'error', title: t('grants.notFullyRevoked'), description: t('auth.dispatchOutdated') },
		};
		showToast(told[paykitState]);
		if (paykitState === 'outdated') noteOutdatedTold(pubky);
		releaseMessages(told[paykitState]);
	}, [
		canRevoke,
		children,
		clientIds,
		dispatch,
		entry,
		going,
		grant,
		navigation,
		paykit,
		pubky,
		sessionId,
		sharedIds,
		store,
		t,
	]);

	return (
		<Sheet id="revoke-grant" title={t('grants.revoke')} gradientType="brand" showBackButton={false}>
			<ScrollView
				testID="RevokeGrantScrollView"
				style={styles.scroll}
				contentContainerStyle={styles.scrollContent}
			>
				<TextBaseM>{t(canRevoke ? message : unavailableMessage)}</TextBaseM>
				{canRevoke && !!paykit?.named?.length && (
					<TextSmM testID="RevokeGrantPaykit">
						{t('grants.revokePaykit', { apps: paykit.named.map(escapeGrantText).join(', ') })}
					</TextSmM>
				)}
				{canRevoke && isUnsure && (
					<TextSmM testID="RevokeGrantPaykitUnknown">{t('grants.revokePaykitUnknown')}</TextSmM>
				)}
				{canRevoke && !!paykit?.sharedNamed?.length && (
					<TextSmM testID="RevokeGrantPaykitShared">
						{t('grants.revokePaykitShared', { apps: paykit.sharedNamed.map(escapeGrantText).join(', ') })}
					</TextSmM>
				)}
				{canRevoke && !!failure && (
					<TextSmM accessibilityRole="alert" accessibilityLiveRegion="polite">
						{failure}
					</TextSmM>
				)}

				<Card style={styles.appCard}>
					<ThemedView style={styles.iconBox} colorName="muted">
						<Key />
					</ThemedView>
					<View style={styles.appText}>
						<TextSmM>{t(isParent ? 'auth.holderId' : 'grants.appId')}</TextSmM>
						<GrantClientId value={grant.client_id} />
						<TextSmM>{getGrantSubtitle(t, grant)}</TextSmM>
					</View>
				</Card>

				{children.length > 0 && (
					<Card style={styles.childrenCard}>
						<TextSmM>{t('grants.affectedApps')}</TextSmM>
						{children.map(child => (
							<GrantClientId key={child.grant_id} value={child.client_id} />
						))}
					</Card>
				)}
				<TextSmM>{t('grants.keysAfterRevoke')}</TextSmM>
				{!isParent && (
					<View style={styles.imageContainer}>
						<Image
							source={require('../images/exclamation-mark.png')}
							style={styles.image}
							resizeMode="contain"
						/>
					</View>
				)}
			</ScrollView>

			{isRevoking && <TextSmM accessibilityLiveRegion="polite">{t('common.staysRunning')}</TextSmM>}
			<View style={styles.buttonContainer}>
				<Button
					text={t(isRevoking ? 'common.close' : 'common.cancel')}
					size="large"
					testID="RevokeGrantCancelButton"
					onPress={closeSheet}
				/>
				<Button
					text={t(failure ? 'common.retry' : 'grants.revokeAction')}
					size="large"
					variant="secondary"
					disabled={!canRevoke || !paykit}
					loading={isRevoking}
					testID="RevokeGrantConfirmButton"
					onPress={revoke}
				/>
			</View>
		</Sheet>
	);
};

const styles = StyleSheet.create({
	scroll: { flex: 1 },
	scrollContent: { flexGrow: 1, gap: 12, paddingBottom: 16 },
	childrenCard: { gap: 8 },
	appCard: {
		minHeight: 96,
		flexDirection: 'row',
		alignItems: 'center',
		gap: 16,
	},
	iconBox: {
		width: 48,
		height: 48,
		borderRadius: 8,
		alignItems: 'center',
		justifyContent: 'center',
	},
	appText: {
		flex: 1,
	},
	imageContainer: {
		flex: 1,
		alignItems: 'center',
		justifyContent: 'center',
	},
	image: {
		width: '100%',
		height: '100%',
		maxWidth: 288,
		maxHeight: 288,
	},
	buttonContainer: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 12,
	},
});

export default memo(RevokeGrantSheet);
