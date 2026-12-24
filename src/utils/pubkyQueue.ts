/** The last call queued for each pubky, until it is done. */
export type PubkyQueue = Map<string, Promise<unknown>>;

/** Run `call` after those queued for `pubky` before it. Other pubkys don't wait. */
export const enqueue = <T>(calls: PubkyQueue, pubky: string, call: () => Promise<T>): Promise<T> => {
	const next = Promise.resolve(calls.get(pubky)).then(call);
	const settled: Promise<unknown> = next
		.catch(() => undefined)
		.then(() => {
			if (calls.get(pubky) === settled) calls.delete(pubky);
		});
	calls.set(pubky, settled);
	return next;
};
