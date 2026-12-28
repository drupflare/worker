/** the bucket, and the domain in front of it, that releases and managed bundles are published to */
export const BUCKET = 'drupflare-cdn';
export const ORIGIN = 'https://cdn.drupflare.com';

/**
 * What a publish uploads out of `dist/`, beyond the tarball itself. `SHA256SUMS` names the tarball;
 * `metrics.json` comes from the metrics lane and is legitimately absent from a release job's `dist/`.
 */
export const PUBLISHED_SIDECARS = ['SHA256SUMS', 'manifest.json', 'metrics.json'] as const;
