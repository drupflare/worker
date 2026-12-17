/** the container compiles on the first request, so the object answers 503 "rebuilding" until it is done */
export async function postFirstrun(
	base: string,
	headers: Record<string, string>,
	body: Record<string, string>
): Promise<void> {
	for (let attempt = 0; ; attempt++) {
		const claimed = await fetch(`${base}/firstrun`, {
			method: 'POST',
			headers: { ...headers, 'content-type': 'application/json' },
			body: JSON.stringify(body)
		});
		if (claimed.ok) return;
		const text = await claimed.text();
		// a stepped job slice holds the interpreter for a moment ('busy'), like a rebuild does
		if (
			claimed.status !== 503 ||
			!(text.includes('rebuilding') || text.includes('busy')) ||
			attempt >= 30
		)
			throw new Error(`firstrun answered ${claimed.status}: ${text}`);
		await new Promise((r) => setTimeout(r, 2_000));
	}
}
