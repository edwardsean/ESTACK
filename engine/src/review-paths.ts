/**
 * What a mistake in is hard to take back, in most projects: who may do what, money, the shape of stored data, and what runs
 * in production. A policy's own `review_paths` replaces it; an empty list turns the rule off. Kept short on purpose: measured
 * on past pull requests, a longer list flagged most of them, and a rule that always fires gets waved through.
 */
export const DEFAULT_REVIEW_PATHS = [
  "**/auth/**", "auth.*", "**/security/**", "permissions.*",
  "**/payment/**", "**/payments/**", "**/billing/**",
  "**/migrations/**", "**/migrate/**", "schema.prisma",
  "*.tf", "**/k8s/**", "**/helm/**", "**/deploy/**",
];
