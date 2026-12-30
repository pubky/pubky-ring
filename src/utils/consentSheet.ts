// The Android link and passkey sheets open beside the full app, which sees neither in its store nor its navigator.
const openSheets = new Set<symbol>();

/** Note that one of them is open. Returns what to call when it is gone. */
export const noteConsentSheet = (): (() => void) => {
	const sheet = Symbol();
	openSheets.add(sheet);
	return () => {
		openSheets.delete(sheet);
	};
};

/** Whether an alert of Ring would open over one of them now. */
export const isConsentSheetOpen = (): boolean => openSheets.size > 0;
