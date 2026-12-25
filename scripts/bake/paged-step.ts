import type { PagedImageIndex } from '../../src/do/paged-image.ts';

/**
 * The paged variant's step in `assets:drupal:bootimage`. The default run never fails on it: a capture
 * that does not run logs why and leaves any paged image already published. `--only=paged` asks for
 * the variant, and then its failure is the exit status.
 */
export async function bakePagedStep(opts: {
	only?: string;
	paths: string;
	capture: (paths: string) => Promise<{ index: PagedImageIndex; files: Map<string, Uint8Array> }>;
	publish: (index: PagedImageIndex, files: Map<string, Uint8Array>) => Promise<void>;
	log?: (line: string) => void;
}): Promise<'baked' | 'not baked'> {
	try {
		const { index, files } = await opts.capture(opts.paths);
		await opts.publish(index, files);
		return 'baked';
	} catch (e) {
		if (opts.only === 'paged') throw e;
		(opts.log ?? console.log)(`paged: not baked (${(e as Error).message})`);
		return 'not baked';
	}
}
