import { describe, expect, it, spyOn } from "bun:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { RangeSelection } from "../../../lib/time-range";
import { Select, SelectContent, SelectItem } from "../../ui/select";
import { TimeRangeSelector } from "../TimeRangeSelector";

describe("time range selector", () => {
	it("offers all presets and waits for a complete, valid local interval", () => {
		let draft: unknown = null;
		const state = spyOn(React, "useState").mockImplementation(() => [
			draft,
			(next: unknown) => {
				draft = next;
			},
		]);
		const id = spyOn(React, "useId").mockReturnValue("test");
		const applied: RangeSelection[] = [];
		const render = () =>
			TimeRangeSelector({
				value: { range: "24h" },
				onChange: (selection) => applied.push(selection),
			});
		try {
			const select = render().props.children.find(
				(child: React.ReactElement) => child?.type === Select,
			);
			const options = select.props.children.find(
				(child: React.ReactElement) => child.type === SelectContent,
			);
			expect(
				options.props.children.map(
					(item: React.ReactElement<{ value: string }>) => {
						expect(item.type).toBe(SelectItem);
						return item.props.value;
					},
				),
			).toEqual([
				"1h",
				"6h",
				"24h",
				"7d",
				"30d",
				"this_month",
				"last_month",
				"custom",
			]);
			select.props.onValueChange("custom");
			const change = (index: number, value: string) => {
				const fields = render()
					.props.children.flat()
					.filter((child: React.ReactElement) => child?.type === "div");
				fields[index].props.children[1].props.onChange({ target: { value } });
			};
			change(0, "2026-01-02T10:00");
			change(1, "2026-02");
			change(1, "2026-01-01T10:00");
			change(1, "2028-01-01T10:00");
			expect(applied).toEqual([]);
			change(1, "2026-01-03T10:00");
			expect(applied).toEqual([
				{
					range: "custom",
					from: new Date("2026-01-02T10:00").toISOString(),
					to: new Date("2026-01-03T10:00").toISOString(),
				},
			]);
		} finally {
			state.mockRestore();
			id.mockRestore();
		}
	});

	it("restores local dates with distinct, labelled inputs", () => {
		const value = {
			range: "custom",
			from: new Date("2026-07-01T12:15").toISOString(),
			to: new Date("2026-07-02T12:30:18.123").toISOString(),
		} as const;
		const selector = <TimeRangeSelector value={value} onChange={() => {}} />;
		const html = renderToStaticMarkup(
			<>
				{selector}
				{selector}
			</>,
		);
		expect(html).toContain("From (your local time)");
		expect(html).toContain("To (your local time)");
		expect(html).toContain('value="2026-07-01T12:15"');
		expect(html).toContain('value="2026-07-02T12:30:18.123"');
		const ids = Array.from(
			html.matchAll(/<label[^>]* for="([^"]+)"/g),
			(match) => match[1],
		);
		expect(new Set(ids).size).toBe(4);
		for (const id of ids) expect(html).toContain(`id="${id}"`);
	});
});
