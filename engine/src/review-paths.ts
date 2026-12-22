/**
 * Every code change is reviewed by an agent that did not write it. A policy's own `review_paths` narrows that to some
 * folders, and an empty list turns it off. Tests, prose and lockfiles never ask for a review on their own.
 */
export const DEFAULT_REVIEW_PATHS = ["**"];
