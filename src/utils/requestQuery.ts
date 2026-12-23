/** Reads the query of an app's request from the link as the app wrote it. */

// Same decode depth as `parseInput`.
const MAX_DECODE_PASSES = 3;
// The `?` that opens the query of a request, whatever its kind.
const REQUEST_QUERY_START = /(?:pubkyauth:?\/\/|signin|signup|_grant)\/?\?/i;

/**
 * The query of the request as its app wrote it. A link wrapped whole in
 * percent-encoding (for example `pubkyring://` plus an encoded `pubkyauth://`
 * link) shows its query only after decoding, so the input is decoded one pass
 * at a time until the request's own query appears, and no further. A `?` that
 * appears earlier inside a value, such as a callback URL, is not the request's.
 * Undefined if the request's query, which `start` finds, never appears.
 */
export const requestQueryOf = (rawInput: string, start = REQUEST_QUERY_START): string | undefined => {
	let input = rawInput;
	for (let pass = 0; pass <= MAX_DECODE_PASSES; pass++) {
		const queryStart = start.exec(input);
		if (queryStart) return input.substring(queryStart.index + queryStart[0].length);
		if (pass === MAX_DECODE_PASSES) break;
		let decoded: string;
		try {
			decoded = decodeURIComponent(input);
		} catch {
			break;
		}
		if (decoded === input) break;
		input = decoded;
	}
	return undefined;
};

export const decodeQueryComponent = (component: string): string | undefined => {
	try {
		return decodeURIComponent(component.replace(/\+/g, ' '));
	} catch {
		return undefined;
	}
};

/**
 * The values of `name` in a query string, which may start with `?`, still
 * encoded. The query ends at the first `#`, and each pair splits at its first
 * `=`. Names are compared decoded.
 */
export const encodedQueryValues = (query: string, name: string): string[] => {
	const fragmentStart = query.indexOf('#');
	const body = (fragmentStart === -1 ? query : query.substring(0, fragmentStart)).replace(/^\?/, '');
	if (!body) return [];
	return body.split('&').flatMap(pair => {
		const separator = pair.indexOf('=');
		const pairName = separator === -1 ? pair : pair.substring(0, separator);
		if ((decodeQueryComponent(pairName) ?? pairName) !== name) return [];
		return [separator === -1 ? '' : pair.substring(separator + 1)];
	});
};

/** The first value of `name` in such a query string, decoded once. One that can't be decoded stays as it is. */
export const readQueryValue = (query: string, name: string): string | undefined => {
	const value = encodedQueryValues(query, name).at(0);
	try {
		return value && decodeURIComponent(value);
	} catch {
		return value;
	}
};
