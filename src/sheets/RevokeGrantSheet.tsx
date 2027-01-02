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
import { getPubky } from '../store/selectors/pubkySelectors.ts';
import { LONG_TOAST_MS } from '../utils/constants.ts';
import { getErrorMessage } from '../utils/errorHandler';
import { getGrantError } from '../utils/grantError.ts';
import { removeAuthorizedGrant, type AuthorizedGrantsEntry } from '../store/slices/authorizedGrantsSlice.ts';
import { refreshAuthorizedGrants } from '../utils/authorizedGrants.ts';
import {
	holdMessages,
	knownDispatchApps,
	knowsAllApps,
	leftAtDispatch,
	noteOutdatedTold,
	signedDispatchApps,
} from '../utils/dispatch.ts';
import {
	endingGrants,
	isDirect,
	isPaykitOnly,
	sharingRecord,
	type EndingGrants,
} from '../utils/grantOrder.ts';

/**
 * What the sheet found about Paykit: the enrolled apps it revokes, and the enrolled ones that keep Paykit
 * because another grant uses their ID, each with those of them it names. Undefined when Ring can't tell. A client
 * ID linked to one going, by the record both write, is among the first when both are enrolled, and in `linked` too.
 * Without that one it is among those that keep Paykit, and in `keeping` too. One that a check is missing for, or
 * that the two disagree on, counts as going with an enrolled one, as that can take its Paykit access.
 */
type PaykitCheck = {
	enrolled?: string[];
	named?: string[];
	shared?: string[];
	sharedNamed?: string[];
	linked?: string[];
	keeping?: string[];
	isLinkUnread?: boolean;
};

/** The apps in `ids` enrolled in Paykit on this device, or undefined when Ring can't tell. */
const readEnrolled = async (pubky: string, ids: string[]): Promise<string[] | undefined> =>
	ids.length === 0
		? []
		: paykitEnrolledApps(pubky, ids)
				.then(res => (res.isOk() ? res.value : undefined))
				.catch(() => undefined);

/** By client ID, those that write the record of its app, too. */
type Links = Map<string, Set<string>>;

/** Add what the `grants` show of the ones going. None is forgotten: the grant that showed it can go. */
const addLinks = (links: Links, grants: GrantInfo[], { own, children }: EndingGrants, going: string[]) => {
	for (const id of going) {
		const itsOwn = [...own, ...children].filter(item => item.client_id === id);
		links.set(id, new Set([...(links.get(id) ?? []), ...sharingRecord(grants, itsOwn)]));
	}
};

const readPaykit = async (
	pubky: string,
	going: string[],
	staying: string[],
	grants: GrantInfo[],
	links: Links,
): Promise<PaykitCheck> => {
	// Those linked to one of the `ids` that don't go anyway, so that no ID is both going and staying.
	const linkedTo = (ids: string[]): string[] =>
		[...new Set(ids.flatMap(id => [...(links.get(id) ?? [])]))].filter(other => !going.includes(other));
	const [goingEnrolled, stayingEnrolled, others] = await Promise.all([
		readEnrolled(pubky, going),
		readEnrolled(pubky, staying),
		readEnrolled(pubky, linkedTo(going)),
	]);
	// Whether a linked one goes or stays depends on whether the one going is enrolled.
	const ofEnrolled = linkedTo(going.filter(id => !goingEnrolled || goingEnrolled.includes(id)));
	// One that may go with an enrolled one is never said to keep it, also when only one check finds it enrolled.
	// Without the linked check, it is not said to lose what its own check found it doesn't have.
	const isNone = (id: string): boolean =>
		staying.includes(id) && !!stayingEnrolled && !stayingEnrolled.includes(id);
	const linked = ofEnrolled.filter(other =>
		others ? others.includes(other) || !!stayingEnrolled?.includes(other) : !isNone(other),
	);
	const found = goingEnrolled ? [...new Set([...(others ?? []), ...linked])] : [];
	const enrolled = goingEnrolled && [...goingEnrolled, ...linked];
	const shared =
		stayingEnrolled && [...new Set([...stayingEnrolled, ...found])].filter(id => !linked.includes(id));
	const known = async (ids: string[] | undefined): Promise<string[] | undefined> =>
		ids?.length ? knownDispatchApps(ids, pubky, grants).catch(() => []) : ids;
	return {
		enrolled,
		named: await known(enrolled),
		shared,
		sharedNamed: await known(shared),
		linked,
		keeping: found.filter(other => !linked.includes(other)),
		isLinkUnread: !others,
	};
};

/**
 * Whether Ring can tell which of the apps have Paykit, those that keep it too. It can't when it couldn't
 * read that, nor while it finds one enrolled that it can't name.
 */
const isSure = ({ enrolled, named, shared, sharedNamed, isLinkUnread }: PaykitCheck): boolean =>
	!isLinkUnread &&
	!!enrolled?.every(id => named?.includes(id)) &&
	!!shared?.every(id => sharedNamed?.includes(id));

/** Whether an app going was found enrolled that Ring can't name. Confirming may take its Paykit access. */
const mayGoUnnamed = ({ enrolled, named }: PaykitCheck): boolean =>
	!!enrolled?.some(id => !named?.includes(id));

const hasOther = (ids: string[] = [], than: string[] = []): boolean => ids.some(id => !than.includes(id));

/**
 * Whether what Ring reads now differs from what the sheet said, so that the user confirms again: another
 * app keeps Paykit, or no longer does, Ring can no longer tell for one, one loses it that it couldn't tell
 * for, or confirming may now take the access of one that it still can't name, or no longer does. An app going
 * that enrolled since then, while Ring could tell, goes with the others, but not a linked one, which the sheet
 * doesn't list. For a grant with nothing but Paykit the sheet never says that Ring can't tell, as only its Paykit access can go.
 */
const saysOtherwise = (now: PaykitCheck, shown: PaykitCheck, isOnlyPaykit: boolean): boolean => {
	if (hasOther(now.sharedNamed, shown.sharedNamed)) return true;
	if (shown.shared?.some(id => now.enrolled?.includes(id))) return true;
	if (hasOther(now.linked, shown.linked)) return true;
	if (!isSure(shown) && hasOther(now.named, shown.named)) return true;
	if (isSure(now) || isOnlyPaykit) return false;
	return (
		isSure(shown) ||
		mayGoUnnamed(now) !== mayGoUnnamed(shown) ||
		hasOther(shown.named, now.named) ||
		hasOther(shown.sharedNamed, now.sharedNamed)
	);
};

/**
 * What the user hears of the Paykit access: also that Ring can't tell whether some of it is left, or that an
 * app keeps it which is linked to one revoked.
 */
type PaykitOutcome = PaykitRevocation | 'unknown' | 'keeping';

// The apps whose revocation is under way. It goes on when its sheet closes, so opening that again starts
// no second. Nor does another row of the app, as the first takes that, too.
const revoking = new Set<string>();

// The apps of which native may have dropped only a request that wasn't signed, until the user hears whether
// they keep their access. When the rest of a revocation fails, native no longer tells that at the next try.
const dropped = new Set<string>();

const appKey = (pubky: string, clientId: string): string => `${pubky}\n${clientId}`;

/**
 * The client IDs of the apps whose grants among `grants` end, and those of them that another app's own grant
 * still uses. Paykit enrollments are kept by client ID, so the latter keep their Paykit access.
 */
const endingApps = (grants: GrantInfo[], { own, children }: EndingGrants): [string[], string[]] => {
	const ending = new Set([...own, ...children].map(item => item.grant_id));
	const kept = new Set(grants.filter(item => !ending.has(item.grant_id)).map(item => item.client_id));
	const ids = [own[0], ...children].map(item => item.client_id);
	return [ids.filter(id => !kept.has(id)), ids.filter(id => kept.has(id))];
};

const isSuite = ({ own }: EndingGrants): boolean => own.some(item => item.kind === 'parent');

/** Whether another suite ends than those that the sheet showed, or another app with one. */
const endsMore = (now: EndingGrants, shown: EndingGrants): boolean => {
	const suites = ({ own }: EndingGrants): string[] =>
		own.filter(item => item.kind === 'parent').map(item => item.grant_id);
	const apps = ({ children }: EndingGrants): string[] => children.map(item => item.client_id);
	return hasOther(suites(now), suites(shown)) || hasOther(apps(now), apps(shown));
};

// How often the sheet looks for what the app got while the rest went, before it leaves that to the user.
const MAX_ROUNDS = 3;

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
	// All that the app has, which can be more than its row stands for.
	const ending = useMemo(() => endingGrants(canRevoke ? entry.grants : [], grant), [canRevoke, entry, grant]);
	const { children } = ending;
	const isParent = isSuite(ending);
	const message = isParent
		? 'grants.revokeParent'
		: ending.own.every(item => item.kind === 'child')
			? 'grants.revokeChild'
			: 'grants.revokeConfirm';
	const [clientIds, sharedIds] = useMemo(() => endingApps(entry.grants, ending), [ending, entry]);
	// Revoking Paykit can't be undone: the app enrolls again only with new keys.
	// Unknown until checked for these apps: confirming waits, so the warning is never skipped.
	const checkKey = `${pubky}\n${clientIds.join('\n')}\n\n${sharedIds.join('\n')}`;
	const [checked, setChecked] = useState<PaykitCheck & { key: string }>();
	const links = useRef<Links>(new Map());
	const paykit = checked?.key === checkKey ? checked : undefined;
	useEffect(() => {
		let active = true;
		addLinks(links.current, entry.grants, ending, clientIds);
		readPaykit(pubky, clientIds, sharedIds, entry.grants, links.current).then(found => {
			if (active) setChecked({ key: checkKey, ...found });
		});
		return () => {
			active = false;
		};
	}, [checkKey, clientIds, ending, entry.grants, pubky, sharedIds]);
	const isUnsure = !!paykit && !isSure(paykit) && !isPaykitOnly(grant);
	// Said only once Ring knows that none of it can stay. Confirming doesn't wait for that. A run can find out
	// meanwhile that another one manages the pubky.
	const notice = useSelector((state: RootState) => getPubky(state, pubky)?.dispatchNotice);
	const [isAllKnown, setIsAllKnown] = useState(false);
	useEffect(() => {
		let active = true;
		knowsAllApps(pubky)
			.catch(() => false)
			.then(known => {
				if (active) setIsAllKnown(known);
			});
		return () => {
			active = false;
			// What comes next is not said on this answer.
			setIsAllKnown(false);
		};
	}, [notice, pubky]);
	// A suite that stays can let its app in again.
	const endsEverywhere =
		canRevoke &&
		ending.own.every(isDirect) &&
		!notice &&
		isAllKnown &&
		!!paykit &&
		isSure(paykit) &&
		!paykit.shared?.length;
	const unavailableMessage = entry.status === 'loading' ? 'grants.loading' : 'grants.listChanged';

	const closeSheet = useCallback((): void => {
		hideSheet('revoke-grant');
	}, []);

	const revoke = useCallback(async (): Promise<void> => {
		if (!canRevoke) return;
		const running = [...clientIds, ...sharedIds, ...(paykit?.linked ?? [])].map(id => appKey(pubky, id));
		if (running.some(app => revoking.has(app))) {
			setFailure(t('grants.revokeInProgress'));
			return;
		}
		running.forEach(app => revoking.add(app));
		// A run can find out meanwhile why an approval ended, and says so only once.
		const releaseMessages = holdMessages();
		const currentEntry = (): AuthorizedGrantsEntry => getAuthorizedGrantsEntry(store.getState(), pubky);
		const isSameSession = (): boolean => currentEntry().sessionId === sessionId;
		const revoked: string[] = [];
		const isLeft = (item: GrantInfo): boolean => item !== grant && !revoked.includes(item.grant_id);
		// The screen behind can load the list again meanwhile. What came or went there changes nothing, except
		// that an app with nothing but Paykit has left by itself when its row is gone.
		const isCurrent = (): boolean =>
			isSameSession() &&
			(!isPaykitOnly(grant) || currentEntry().grants.some(item => item.grant_id === grant.grant_id));
		const removeRevoked = (): void =>
			revoked.forEach(grantId => dispatch(removeAuthorizedGrant({ pubky, grantId })));
		let paykitState: PaykitOutcome = 'later';
		let keeping: string[] = [];
		setIsRevoking(true);
		setFailure('');
		try {
			// An app this device enrolled in Paykit loses its payment permissions first: its
			// Dispatch certificate stays valid after the Homeserver grant goes.
			if (!isCurrent() || !paykit) throw new Error(t('grants.listChanged'));
			const failed = (error: Error, what: string): Error =>
				new Error(getGrantError(error, what, t('grants.revokeTryAgain')));
			// What the app has is read from the Homeserver, as the list on screen can have missed some of it.
			const listNow = async (isLastRound = false): Promise<GrantInfo[]> => {
				const server = await listAuthorizedGrants({ pubky, dispatch });
				if (server.isErr()) throw failed(server.error, 'Failed to load the authorized apps');
				const { grants } = server.value;
				const now = endingGrants(grants, grant);
				// Nor may other apps lose their access with a suite that the sheet didn't show.
				if (server.value.sessionId === sessionId && !endsMore(now, ending) && !(isLastRound && now.own.some(isLeft)))
					return grants;
				refreshAuthorizedGrants({ pubky, dispatch, forceReload: true });
				throw new Error(t('grants.listChanged'));
			};
			const listed = [...(await listNow()), ...entry.grants.filter(isPaykitOnly)];
			const found = endingGrants(listed, grant);
			// Read once more, too, and revoked exactly as read. One of the apps going that enrolled since the
			// sheet checked goes with them. The user first sees an app that stays, and whether Ring can
			// check the ones going, if that changed: when it can't, the sheet says that their Paykit stays.
			const [going, staying] = endingApps(listed, found);
			addLinks(links.current, listed, found, going);
			const foundPaykit = await readPaykit(pubky, going, staying, listed, links.current);
			if (saysOtherwise(foundPaykit, paykit, isPaykitOnly(grant))) {
				setChecked({ ...paykit, ...foundPaykit });
				throw new Error(t(closed.current ? 'grants.listChanged' : 'grants.revokePaykitChanged'));
			}
			// Native is asked to revoke only the apps going, not those linked to them.
			const isGoing = (id: string): boolean => going.includes(id);
			const enrolled = foundPaykit.enrolled?.filter(isGoing);
			// Paykit is all the sheet showed of this app: without it that would stay.
			if (!enrolled && isPaykitOnly(grant)) throw new Error(t('grants.revokeTryAgain'));
			// Native lists them only until they are revoked.
			const signing = signedDispatchApps(foundPaykit.named?.filter(isGoing) ?? [], pubky, listed);
			const signed = await signing.catch((): string[] => []);
			if (!isCurrent()) throw new Error(t('grants.listChanged'));
			// A row with nothing but Paykit is of an app that an approval was signed for.
			const unsigned = isPaykitOnly(grant) ? [] : (enrolled ?? []).filter(id => !signed.includes(id));
			unsigned.forEach(id => dropped.add(appKey(pubky, id)));
			const revokedPaykit = await revokeDispatchEnrollments({ pubky, clientIds: enrolled ?? [], isCurrent });
			if (revokedPaykit.isErr()) throw revokedPaykit.error;
			paykitState = revokedPaykit.value;
			const end = async (item: GrantInfo): Promise<void> => {
				const grantId = item.grant_id;
				if (!isPaykitOnly(item)) {
					const result = await revokeAuthorizedGrant({ pubky, sessionId, grantId, isCurrent: isSameSession });
					if (result.isErr()) throw failed(result.error, 'Failed to revoke an authorized app');
				}
				revoked.push(grantId);
			};
			// The app could sign itself in until the Dispatch took that, or while its other grants went. So what it
			// has by then goes, too, before the sheet says that it is out. The shown one last: while it is left, the
			// user can try again.
			let others = found.own.filter(isLeft);
			for (let round = 1; round === 1 || others.length; round++) {
				for (const item of others) await end(item);
				others = endingGrants(await listNow(round === MAX_ROUNDS), grant).own.filter(isLeft);
				listed.push(...others);
			}
			// Otherwise the rest of what the app has went all the same.
			if (isPaykitOnly(grant) && !revoked.length) {
				if (paykitState === 'later') throw new Error(t('grants.revokeLaterPaykitOnly'));
				if (paykitState === 'clock') throw new Error(t('auth.dispatchPending.clock'));
				if (paykitState === 'outdated') {
					noteOutdatedTold(pubky);
					throw new Error(t('auth.dispatchOutdated'));
				}
			}
			await end(grant);
			const gone = [...revoked, ...found.children.map(item => item.grant_id)];
			if (paykitState === 'done') {
				const known = [...signed, ...(foundPaykit.sharedNamed ?? [])];
				const goingKeys = going.map(id => appKey(pubky, id));
				const isAnyDropped = goingKeys.some(app => dropped.has(app));
				paykitState = (await leftAtDispatch(gone, pubky, listed, known, isAnyDropped)) ?? 'done';
				goingKeys.forEach(app => dropped.delete(app));
			}
			if (paykitState === 'done') {
				const { shared, sharedNamed, linked, isLinkUnread } = foundPaykit;
				const linkedLeft = await readEnrolled(pubky, linked ?? []);
				// Nor did the user hear of one that keeps Paykit if Ring couldn't read or name it.
				const isKeptTold = shared?.every(id => sharedNamed?.includes(id));
				keeping = foundPaykit.keeping ?? [];
				if (!enrolled || !isKeptTold || isLinkUnread || !linkedLeft || linkedLeft.length)
					paykitState = 'unknown';
				else if (keeping.length) paykitState = 'keeping';
			}
			// Revoked, whatever a refresh meanwhile lists. Another session has its own list.
			if (!isSameSession()) throw new Error(t('grants.listChanged'));
		} catch (error) {
			const reason = getErrorMessage(error, t('grants.revokeFailed'));
			if (isSameSession()) removeRevoked();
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
			keeping: {
				type: 'error',
				title: t('grants.notFullyRevoked'),
				description: t('grants.revokePaykitShared', { apps: keeping.map(escapeGrantText).join(', ') }),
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
		clientIds,
		dispatch,
		ending,
		entry,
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
				{endsEverywhere && <TextSmM testID="RevokeGrantEverywhere">{t('grants.revokeEverywhere')}</TextSmM>}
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
						<TextSmM>{t(grant.kind === 'parent' ? 'auth.holderId' : 'grants.appId')}</TextSmM>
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
