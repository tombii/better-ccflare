import { useState } from "react";
import { useAccounts, useUsageHistory } from "../../hooks/queries";
import type { RangeSelection } from "../../lib/time-range";
import { TimeRangeSelector } from "../overview/TimeRangeSelector";
import { Card } from "../ui/card";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "../ui/select";
import { formatPredictionAnnotation } from "./chart-data";
import {
	isPastRange,
	pickDefaultAccount,
	rangeToMs,
	sortAccountsActiveFirst,
	usageEmptyStateMessage,
} from "./tab-helpers";
import { UsageHistoryChart } from "./UsageHistoryChart";

export function UsageHistoryTab() {
	const { data: accounts } = useAccounts();
	const [accountId, setAccountId] = useState<string>("");
	const [range, setRange] = useState<RangeSelection>({ range: "24h" });

	const selected = accountId || pickDefaultAccount(accounts) || "";
	const selectedAccount = accounts?.find((a) => a.id === selected);
	const { data, isLoading } = useUsageHistory(selected, range);
	const windows = data?.windows ?? [];
	// Bucket "now" to 1-minute granularity (matching the chart's nowBucket) so the
	// per-window annotations use a single, stable reference rather than a fresh
	// Date.now() per window per render — avoids sub-minute ETA display drift.
	const now = Date.now();
	const nowBucket = Math.floor(now / 60_000) * 60_000;
	const past = isPastRange(range, now);

	return (
		<div className="space-y-4">
			<div className="flex flex-wrap items-end gap-3">
				<Select value={selected} onValueChange={setAccountId}>
					<SelectTrigger className="w-64">
						<SelectValue placeholder="Select account" />
					</SelectTrigger>
					<SelectContent>
						{sortAccountsActiveFirst(accounts ?? []).map((a) => (
							<SelectItem key={a.id} value={a.id}>
								{a.name}
								{a.paused ? " (paused)" : ""}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
				<TimeRangeSelector value={range} onChange={setRange} />
			</div>

			<Card className="p-4">
				<UsageHistoryChart
					windows={windows}
					rangeMs={rangeToMs(range, nowBucket)}
					showForecast={!past}
					loading={isLoading}
					emptyState={usageEmptyStateMessage(selectedAccount, past)}
				/>
			</Card>

			{!past && windows.length > 0 && (
				<Card className="p-4 space-y-1 text-sm">
					{windows.map((w) => (
						<div key={w.window}>{formatPredictionAnnotation(w, nowBucket)}</div>
					))}
				</Card>
			)}
		</div>
	);
}
