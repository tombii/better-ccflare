import type { Logger } from "@better-ccflare/logger";

/**
 * Run a store write without awaiting it, but keep a rejection out of the
 * unhandled-rejection path (which exits the process under Bun). Selection
 * runs synchronously, so callers cannot await these writes — log and carry on
 * instead; the next selection re-derives state from the database anyway.
 */
export function fireAndForget(
	result: void | Promise<void>,
	log: Logger,
	action: string,
): void {
	Promise.resolve(result).catch((err: unknown) => {
		const reason = err instanceof Error ? err.message : String(err);
		log.warn(`Failed to ${action}: ${reason}`);
	});
}
