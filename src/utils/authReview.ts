let latestReviewId = 0;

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
