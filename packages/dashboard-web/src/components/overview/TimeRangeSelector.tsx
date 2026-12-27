import { format } from "date-fns";
import { Clock } from "lucide-react";
import { useId, useState } from "react";
import { TIME_RANGES, type TimeRange } from "../../constants";
import {
	isValidCustomRange,
	type RangeSelection,
	rangeOptions,
} from "../../lib/time-range";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "../ui/select";

interface TimeRangeSelectorProps {
	value: RangeSelection;
	onChange: (value: RangeSelection) => void;
}

function localDate(iso?: string) {
	if (!iso) return "";
	return format(new Date(iso), "yyyy-MM-dd'T'HH:mm:ss.SSS").replace(
		/(:00)?\.000$/,
		"",
	);
}

export function TimeRangeSelector({ value, onChange }: TimeRangeSelectorProps) {
	const id = useId();
	const [draft, setDraft] = useState<{ from: string; to: string } | null>(null);
	const custom =
		draft ??
		(value.range === "custom"
			? {
					from: localDate(value.from),
					to: localDate(value.to),
				}
			: null);

	function selectRange(range: string) {
		if (range === "custom") {
			setDraft({ from: "", to: "" });
		} else {
			setDraft(null);
			onChange({ range: range as TimeRange });
		}
	}

	function editDates(dates: { from: string; to: string }) {
		if (!isValidCustomRange(dates.from, dates.to)) {
			setDraft(dates);
			return;
		}
		setDraft(null);
		onChange({
			range: "custom",
			from: new Date(dates.from).toISOString(),
			to: new Date(dates.to).toISOString(),
		});
	}

	return (
		<div className="flex flex-wrap items-end gap-2 min-w-0">
			<Clock className="h-4 w-4 mb-2.5 text-muted-foreground" />
			<Select
				value={custom ? "custom" : value.range}
				onValueChange={selectRange}
			>
				<SelectTrigger aria-label="Select range" className="w-[150px]">
					<SelectValue />
				</SelectTrigger>
				<SelectContent>
					{rangeOptions.map((range) => (
						<SelectItem key={range} value={range}>
							{TIME_RANGES[range]}
						</SelectItem>
					))}
				</SelectContent>
			</Select>
			{custom &&
				(["from", "to"] as const).map((field) => (
					<div key={field} className="space-y-1 min-w-0">
						<Label htmlFor={`${id}-${field}`}>
							{field === "from" ? "From" : "To"} (your local time)
						</Label>
						<Input
							id={`${id}-${field}`}
							type="datetime-local"
							step="any"
							value={custom[field]}
							onChange={(event) =>
								editDates({ ...custom, [field]: event.target.value })
							}
						/>
					</div>
				))}
			{draft && (
				<p role="status" className="basis-full text-xs text-muted-foreground">
					Showing the previous range. Choose a start and a later end between
					2000 and 2100, up to 400 days apart.
				</p>
			)}
		</div>
	);
}
