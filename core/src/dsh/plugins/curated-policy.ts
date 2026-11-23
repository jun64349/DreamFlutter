export interface CuratedResource {
	readonly version: string;
	readonly bytes: number;
	readonly sha256: string;
	readonly file: string;
}

export const curatedModuleId = "experiment-compare";
export const curatedFeedDirectory = "DreamFlutter-module-feed";

const original: CuratedResource = {
	version: "1.0.0", bytes: 263,
	sha256: "91ba9b76386734ed3b0fce66a1f234ae5f7c253883a2ea0e3104df50b844d5d9",
	file: "DreamFlutter-module-experiment-compare-1.0.0.json",
};
const recoveryPreset: CuratedResource = {
	version: "1.0.1", bytes: 341,
	sha256: "58fcd80c4f715ab31296e542365b23d19ae28503c84c223c1b1d9efe891d28ad",
	file: "DreamFlutter-module-experiment-compare-1.0.1.json",
};
export const curatedResources = [original, recoveryPreset] as const;

// Every supported Windows build includes the same v1 reader and explicitly approves both
// byte sequences. Adding support for another module or payload requires a reviewed app build.
export const curatedReleases = new Map<string, CuratedResource>([
	["1.6.0", original],
	["1.6.1", recoveryPreset],
	["2.0.0-preview.1", recoveryPreset],
	["2.0.0-preview.2", recoveryPreset],
	["2.0.0-preview.3", recoveryPreset],
]);
