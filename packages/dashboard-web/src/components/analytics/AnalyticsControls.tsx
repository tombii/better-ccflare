import { RefreshCw } from "lucide-react";
import type { RangeSelection } from "../../lib/time-range";
import { TimeRangeSelector } from "../overview/TimeRangeSelector";
import { Button } from "../ui/button";
import { AnalyticsFilters, type FilterState } from "./AnalyticsFilters";

interface AnalyticsControlsProps {
	timeRange: RangeSelection;
	setTimeRange: (range: RangeSelection) => void;
	viewMode: "normal" | "cumulative";
	setViewMode: (mode: "normal" | "cumulative") => void;
	filters: FilterState;
	setFilters: (filters: FilterState) => void;
	availableAccounts: string[];
	availableModels: string[];
	availableApiKeys: string[];
	activeFilterCount: number;
	filterOpen: boolean;
	setFilterOpen: (open: boolean) => void;
	loading: boolean;
	onRefresh: () => void;
}

export function AnalyticsControls({
	timeRange,
	setTimeRange,
	viewMode,
	setViewMode,
	filters,
	setFilters,
	availableAccounts,
	availableModels,
	availableApiKeys,
	activeFilterCount,
	filterOpen,
	setFilterOpen,
	loading,
	onRefresh,
}: AnalyticsControlsProps) {
	return (
		<div className="flex flex-col sm:flex-row flex-wrap gap-4 justify-between">
			<div className="flex flex-wrap items-end gap-2 min-w-0">
				<TimeRangeSelector value={timeRange} onChange={setTimeRange} />

				<AnalyticsFilters
					filters={filters}
					setFilters={setFilters}
					availableAccounts={availableAccounts}
					availableModels={availableModels}
					availableApiKeys={availableApiKeys}
					activeFilterCount={activeFilterCount}
					filterOpen={filterOpen}
					setFilterOpen={setFilterOpen}
				/>
			</div>

			<div className="flex gap-2">
				<div className="flex gap-1 bg-muted rounded-md p-1">
					<Button
						variant={viewMode === "normal" ? "default" : "ghost"}
						size="sm"
						className="h-8 px-3"
						onClick={() => setViewMode("normal")}
					>
						Normal
					</Button>
					<Button
						variant={viewMode === "cumulative" ? "default" : "ghost"}
						size="sm"
						className="h-8 px-3"
						onClick={() => setViewMode("cumulative")}
					>
						Cumulative
					</Button>
				</div>
				<Button
					variant="outline"
					size="sm"
					onClick={onRefresh}
					disabled={loading}
				>
					<RefreshCw
						className={`h-4 w-4 mr-2 ${loading ? "animate-spin" : ""}`}
					/>
					Refresh
				</Button>
			</div>
		</div>
	);
}
