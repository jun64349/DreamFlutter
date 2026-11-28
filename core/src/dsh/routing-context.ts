import { AsyncLocalStorage } from "node:async_hooks";

const session = new AsyncLocalStorage<{ id?: string; recordMemberWindow?: (window: number) => void }>();

/** Supply the owning session to the gateway's programmatic virtual model route. */
export function withDshRouteSession<T>(id: string | undefined, resolve: () => T, recordMemberWindow?: (window: number) => void): T {
	return id || recordMemberWindow ? session.run({ id, recordMemberWindow }, resolve) : resolve();
}

export function dshRouteSessionId(): string | undefined {
	return session.getStore()?.id;
}

export function noteDshRouteMemberWindow(window: number): void {
	session.getStore()?.recordMemberWindow?.(window);
}
