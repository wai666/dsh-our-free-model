# Bounded ZIP reader integration contract

Status: implementation contract; this document is not a ZIP decoder and does not enable ZIP extraction.

## Scope

Add ZIP as a first-class format to `packages/local-hub/shared/archive.mjs`, preserving the existing extraction transaction. Do not replace the archive abstraction or invoke arbitrary executables found through PATH.

## Existing transaction invariants

The current shared archive layer owns:

- trusted archive and destination resolution through `checkedPath`;
- fresh quarantine staging;
- member-name validation and duplicate/case-fold collision checks;
- member-count, expanded-size, and compression-ratio limits;
- post-extraction tree scan through `plain` and containment checks;
- archive identity checks before/after extraction;
- cleanup through `removeOwned`;
- atomic destination commit.

A ZIP implementation must remain inside this transaction and reuse these checks wherever possible.

## ZIP reader requirements

1. Identify ZIP using file structure/signatures, not filename suffix alone.
2. Parse EOCD and central-directory records with strict offset/length bounds.
3. Reject multi-disk, encrypted, ZIP64 (until explicitly implemented), malformed, overlapping, and out-of-range records.
4. Require local-header metadata to agree with central-directory metadata.
5. Initially support only Stored and Deflate; reject all other methods distinctly.
6. Reject symlinks and special files using external attributes.
7. Normalize names through the existing member-name policy; reject absolute paths, traversal, backslashes, control characters, duplicate/case-fold paths, and file/directory conflicts.
8. Enforce entry count, per-entry and total expanded byte limits, and compression ratio before and during streaming.
9. Verify exact expanded size and CRC-32 for every regular file.
10. Create files exclusively inside the fresh quarantine tree with restrictive permissions; never follow archive-created links.
11. After extraction, compare the actual tree with the validated manifest and retain archive identity checks and atomic commit.
12. On cancellation or any parse/decompression/CRC ambiguity, clean the quarantine tree and fail closed.

## Required tests

- Valid: Stored, Deflate, nested paths, implicit/explicit directories, empty files, UTF-8 names permitted by policy.
- Invalid: truncated EOCD/central/local records, invalid offsets, inconsistent headers, CRC/size mismatch, encrypted entries, unsupported methods, traversal/absolute/drive/backslash paths, NUL/control bytes, duplicate and case-fold collisions, symlink/special-file attributes, file-directory conflicts, ZIP bombs, cancellation, pre-existing destination, archive mutation during extraction.
- Regression: existing tar, tar.gz, tar.bz2, tar.xz fixtures remain unchanged.

## Bun installer acceptance

The official pinned Bun Linux x64 ZIP must pass the same reader path. Only after extraction may the installer verify the executable SHA-256, run `bun --version`, and persist the managed runtime record. Do not update PATH or mutate system Bun.

## Dependency gate

Before adding a ZIP dependency, review maintenance status, license, transitive dependencies, lockfile impact, bounded streaming behavior, and metadata exposure. Do not introduce an unreviewed dependency or an ad-hoc unbounded inflate path.

## Release gates

- Run the ZIP adversarial matrix and the full relevant OFM test suite on Linux x64.
- Reproduce the original install failure against the exact deployed OFM build.
- Verify the pinned Bun archive SHA-256, extracted executable SHA-256, and version.
- Restart only the OFM component/plugin requiring Bun.
- Keep NAS, Metapi configuration, accounts, and production model routing unchanged until the separate deployment approval gate is satisfied.
