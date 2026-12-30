import type { AuthActionData } from './actions/authAction';

let latestReviewId = 0;
const linkReviewWatchers = new Set<(request: AuthActionData) => void>();

/** A newer input supersedes any review still waiting for parsing or homeserver support. */
export const beginAuthReview = (isActive: () => boolean = () => true): (() => boolean) => {
	if (!isActive()) return () => false;
	const reviewId = ++latestReviewId;
	return () => reviewId === latestReviewId && isActive();
};

/** Whether the input being reviewed now is still the newest one. */
export const watchAuthReview = (): (() => boolean) => {
	const reviewId = latestReviewId;
	return () => reviewId === latestReviewId;
};

/** The Android link sheet shows `request`. */
export const noteLinkReview = (request: AuthActionData): void =>
	linkReviewWatchers.forEach(watcher => watcher(request));

export const watchLinkReviews = (watcher: (request: AuthActionData) => void): (() => void) => {
	linkReviewWatchers.add(watcher);
	return () => {
		linkReviewWatchers.delete(watcher);
	};
};
