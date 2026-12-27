import { useCallback, useEffect, useMemo, useRef } from "react";
import { useSearchParams } from "react-router-dom";
import type { FilterState } from "../components/analytics/AnalyticsFilters";
import {
	type AnalyticsMetric,
	type AnalyticsUrlState,
	decodeAnalyticsState,
	encodeAnalyticsState,
	hasAnalyticsParams,
	normalizeState,
} from "../lib/analytics-url-state";
import type { RangeSelection } from "../lib/time-range";

const STORAGE_KEY = "better-ccflare:analytics-state";

function readStoredState(): AnalyticsUrlState | null {
	if (typeof window === "undefined") return null;
	try {
		const raw = window.localStorage.getItem(STORAGE_KEY);
		if (!raw) return null;
		return normalizeState(JSON.parse(raw));
	} catch {
		return null;
	}
}

function writeStoredState(state: AnalyticsUrlState): void {
	if (typeof window === "undefined") return;
	try {
		window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
	} catch {
		// ignore — storage unavailable / quota; the URL still holds the state
	}
}

export interface UseAnalyticsUrlState {
	timeRange: RangeSelection;
	selectedMetric: AnalyticsMetric;
	viewMode: "normal" | "cumulative";
	modelBreakdown: boolean;
	filters: FilterState;
	setTimeRange: (range: RangeSelection) => void;
	setSelectedMetric: (metric: string) => void;
	setViewMode: (mode: "normal" | "cumulative") => void;
	setModelBreakdown: (value: boolean) => void;
	setFilters: (filters: FilterState) => void;
}

/**
 * Syncs the Analytics page view controls with the URL query string (single
 * source of truth) and localStorage (seed/backup). Drop-in for the 5 useState
 * calls AnalyticsTab previously held.
 */
export function useAnalyticsUrlState(): UseAnalyticsUrlState {
	const [searchParams, setSearchParams] = useSearchParams();

	// The URL is the single source of truth for analytics view state.
	const state = useMemo(
		() => decodeAnalyticsState(searchParams),
		[searchParams],
	);

	// On first mount, if the URL has no analytics params, seed it from the saved
	// preference using replace (no new history entry). The `didSeed` guard makes
	// this run exactly once: without it, re-running when `searchParams` changes
	// would re-seed the stored value and fight the user when they reset a control
	// back to its default. `skipMirror` stops the persistence effect below from
	// clobbering the saved value with defaults during the pre-seed render.
	const didSeed = useRef(false);
	const skipMirror = useRef(false);
	useEffect(() => {
		if (didSeed.current) return;
		didSeed.current = true;
		if (hasAnalyticsParams(searchParams)) return;
		const stored = readStoredState();
		if (!stored) return;
		const seeded = encodeAnalyticsState(stored);
		if (seeded.toString() === "") return;
		skipMirror.current = true;
		setSearchParams(seeded, { replace: true });
	}, [searchParams, setSearchParams]);

	// Mirror the active state to localStorage so the next visit can restore it.
	useEffect(() => {
		if (skipMirror.current) {
			skipMirror.current = false;
			return;
		}
		writeStoredState(state);
	}, [state]);

	const timeRange = useMemo(
		() => ({ range: state.timeRange, from: state.from, to: state.to }),
		[state.timeRange, state.from, state.to],
	);

	// The metric select emits a raw string. normalizeState validates it.
	const setFields = useCallback(
		(
			fields: Partial<Omit<AnalyticsUrlState, "selectedMetric">> & {
				selectedMetric?: string;
			},
		) => {
			setSearchParams(
				(prev) =>
					encodeAnalyticsState(
						normalizeState({ ...decodeAnalyticsState(prev), ...fields }),
					),
				{ replace: true },
			);
		},
		[setSearchParams],
	);

	const setTimeRange = useCallback(
		({ range, from, to }: RangeSelection) =>
			setFields({ timeRange: range, from, to }),
		[setFields],
	);
	const setSelectedMetric = useCallback(
		(selectedMetric: string) => setFields({ selectedMetric }),
		[setFields],
	);
	const setViewMode = useCallback(
		(viewMode: "normal" | "cumulative") => setFields({ viewMode }),
		[setFields],
	);
	const setModelBreakdown = useCallback(
		(modelBreakdown: boolean) => setFields({ modelBreakdown }),
		[setFields],
	);
	const setFilters = useCallback(
		(filters: FilterState) => setFields({ filters }),
		[setFields],
	);

	return {
		timeRange,
		selectedMetric: state.selectedMetric,
		viewMode: state.viewMode,
		modelBreakdown: state.modelBreakdown,
		filters: state.filters,
		setTimeRange,
		setSelectedMetric,
		setViewMode,
		setModelBreakdown,
		setFilters,
	};
}
