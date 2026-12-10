import type { EpochPageStore } from './epoch-store';
import type { SpacePageStore } from './space-store';

/** the page store of a streaming cut: epoch rows, or a durabledb capsule space */
export type StreamPages = EpochPageStore | SpacePageStore;
