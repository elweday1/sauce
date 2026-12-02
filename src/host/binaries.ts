/**
 * Layer-1 Generic Binary Resolution & Declarative Dependency Prober (`src/host/binaries.ts`).
 *
 * ZERO hardcoded desktop binaries or app knowledge!
 * Every module (`ModuleDef.binaries`) and provider (`ProviderFactory.binaries`) declares its
 * own required/optional external binary dependencies; the host collects declarations from
 * active modules/providers, feeds them to `runHostDoctor()`, and provides cached lookups
 * (`resolveBinary`, `hasBinary`, `hasAnyBinary`) so features degrade cleanly when absent.
 *
 * Pure Layer-1 TypeScript — dual-runtime (GJS + Node.js).
 */

import { findProgramInPathSync, getHomeDir, isExecutableSync } from './env.ts';
import type { BinaryDependency } from './types.ts';

/** A single declared binary dependency annotated with the module or provider ID that declared it. */
export interface DeclaredBinarySource {
	readonly ownerId: string;
	readonly dep: BinaryDependency;
}

/** Deduplicated availability result for a binary declared by one or more modules/providers. */
export interface BinaryCheckResult {
	readonly bin: string;
	readonly alternatives: readonly string[];
	readonly required: boolean;
	readonly available: boolean;
	readonly resolvedName: string | null;
	readonly path: string | null;
	readonly declaredBy: readonly string[];
	readonly purpose?: string;
	readonly fallback?: string;
}

/** Aggregated probe summary embedded in `DoctorReport`. */
export interface BinaryProbeSummary {
	readonly available: readonly string[];
	readonly missing: readonly string[];
	readonly entries: readonly BinaryCheckResult[];
}

const binaryPathCache = new Map<string, string | null>();

/** Clears the cached binary lookup table (e.g. before a fresh doctor run or reload). */
export function invalidateBinaryCache(): void {
	binaryPathCache.clear();
}

/**
 * Resolves an executable binary path across `$PATH` and `~/.local/bin/<name>`, caching
 * the result so repeated UI/provider capability checks have zero filesystem overhead.
 */
export function resolveBinary(
	name: string,
	finder: (bin: string) => string | null = findProgramInPathSync
): string | null {
	const clean = name.trim();
	if (!clean) return null;

	const useCache = finder === findProgramInPathSync;
	if (useCache && binaryPathCache.has(clean)) {
		return binaryPathCache.get(clean) ?? null;
	}

	let found = finder(clean);
	if (!found && !clean.includes('/')) {
		const home = getHomeDir().replace(/\/+$/, '');
		const localCandidate = `${home}/.local/bin/${clean}`;
		if (finder === findProgramInPathSync) {
			if (isExecutableSync(localCandidate)) {
				found = localCandidate;
			}
		} else {
			const alt = finder(localCandidate);
			if (alt) found = alt;
		}
	}

	if (useCache) {
		binaryPathCache.set(clean, found);
	}
	return found;
}

/** Returns `true` if `name` is installed and executable in `$PATH` or `~/.local/bin`. */
export function hasBinary(
	name: string,
	finder: (bin: string) => string | null = findProgramInPathSync
): boolean {
	return resolveBinary(name, finder) !== null;
}

/** Returns the first available `{ name, path }` from `candidates`, or `null` if none exist. */
export function resolveAnyBinary(
	candidates: readonly string[],
	finder: (bin: string) => string | null = findProgramInPathSync
): { name: string; path: string } | null {
	for (const candidate of candidates) {
		const path = resolveBinary(candidate, finder);
		if (path) return { name: candidate, path };
	}
	return null;
}

/** Returns `true` if at least one binary in `candidates` is installed and executable. */
export function hasAnyBinary(
	candidates: readonly string[],
	finder: (bin: string) => string | null = findProgramInPathSync
): boolean {
	return resolveAnyBinary(candidates, finder) !== null;
}

/**
 * Deduplicates and probes binary dependencies declared by active modules & providers.
 */
export function probeDeclaredBinaries(
	declarations: readonly DeclaredBinarySource[],
	finder: (bin: string) => string | null = findProgramInPathSync
): BinaryProbeSummary {
	interface MergedSpec {
		bin: string;
		alternatives: Set<string>;
		required: boolean;
		declaredBy: Set<string>;
		purpose?: string;
		fallback?: string;
	}

	const merged = new Map<string, MergedSpec>();

	for (const { ownerId, dep } of declarations) {
		const key = dep.bin.trim();
		if (!key) continue;
		let rec = merged.get(key);
		if (!rec) {
			rec = {
				bin: key,
				alternatives: new Set<string>(),
				required: Boolean(dep.required),
				declaredBy: new Set<string>(),
				purpose: dep.purpose,
				fallback: dep.fallback
			};
			merged.set(key, rec);
		}
		if (dep.required) rec.required = true;
		rec.declaredBy.add(ownerId);
		for (const alt of dep.alternatives ?? []) {
			if (alt.trim() && alt.trim() !== key) rec.alternatives.add(alt.trim());
		}
		if (!rec.purpose && dep.purpose) rec.purpose = dep.purpose;
		if (!rec.fallback && dep.fallback) rec.fallback = dep.fallback;
	}

	const available: string[] = [];
	const missing: string[] = [];
	const entries: BinaryCheckResult[] = [];

	for (const rec of [...merged.values()].sort((a, b) => a.bin.localeCompare(b.bin))) {
		const alts = [...rec.alternatives];
		const candidates = [rec.bin, ...alts];
		const hit = resolveAnyBinary(candidates, finder);
		const isPresent = hit !== null;
		if (isPresent) available.push(rec.bin);
		else missing.push(rec.bin);

		entries.push({
			bin: rec.bin,
			alternatives: alts,
			required: rec.required,
			available: isPresent,
			resolvedName: hit?.name ?? null,
			path: hit?.path ?? null,
			declaredBy: [...rec.declaredBy].sort(),
			purpose: rec.purpose,
			fallback: rec.fallback
		});
	}

	return { available, missing, entries };
}
