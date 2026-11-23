export interface CuratedResource {
	readonly version: string;
	readonly bytes: number;
	readonly sha256: string;
	readonly file: string;
}

export interface CuratedModulePolicy {
	readonly moduleId: string;
	/** Approved resources, from oldest to newest. */
	readonly resources: readonly CuratedResource[];
	readonly releases: ReadonlyMap<string, CuratedResource>;
}

export const curatedFeedDirectory = "DreamFlutter-module-feed";

/** Only reviewed data assets for explicitly bundled modules may be listed here. */
export const curatedPolicies: readonly CuratedModulePolicy[] = [];
