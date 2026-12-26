// fork: sidebar filter and sort, see FORK.md.
import { useGT } from "gt-react";
import {
  ArrowDownUpIcon,
  ArrowDownWideNarrowIcon,
  ArrowUpNarrowWideIcon,
  LayersIcon,
} from "lucide-react";

import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  SIDEBAR_GROUPINGS,
  SIDEBAR_THREAD_SORTS,
  type SidebarGrouping,
  type SidebarThreadSort,
  type SidebarView,
} from "./sidebarView";

function ViewSelect<Value extends string>(props: {
  label: string;
  value: Value;
  options: readonly Value[];
  labels: Record<Value, string>;
  onOpen: () => void;
  onChange: (value: Value) => void;
}) {
  return (
    <Select<Value>
      onOpenChange={(open) => {
        if (open) props.onOpen();
      }}
      value={props.value}
      onValueChange={(value) => {
        if (value !== null) props.onChange(value);
      }}
    >
      <SelectTrigger size="compact" aria-label={props.label}>
        <SelectValue>{props.labels[props.value]}</SelectValue>
      </SelectTrigger>
      <SelectPopup alignItemWithTrigger={false}>
        {props.options.map((option) => (
          <SelectItem key={option} value={option}>
            {props.labels[option]}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

export function SidebarSortControls(props: {
  readonly view: SidebarView;
  readonly onViewChange: (update: (view: SidebarView) => SidebarView) => void;
  readonly onSelectOpen: () => void;
  readonly folderOrderNote: string | null;
}) {
  const { view, onViewChange } = props;
  const gt = useGT();
  const sortLabels: Record<SidebarThreadSort, string> = {
    "latest-message": gt`My last message`,
    "last-activity": gt`Last activity`,
    newest: gt`Date created`,
    "needs-me": gt`Needs me`,
  };
  const groupLabels: Record<SidebarGrouping, string> = {
    project: gt`Project`,
    tag: gt`Tag`,
    status: gt`Status`,
    none: gt`None`,
  };
  const sortBy = gt`Sort by`;
  const groupBy = gt`Group by`;
  const priority = view.sort === "needs-me";
  const forward = priority ? gt`Needs me first` : gt`Newest first`;
  const backward = priority ? gt`Needs me last` : gt`Oldest first`;
  const order = view.reverseSort ? backward : forward;
  const next = view.reverseSort ? forward : backward;
  const directionLabel = gt`${{ order }}. Switch to ${{ next }}`;
  const DirectionIcon = view.reverseSort ? ArrowUpNarrowWideIcon : ArrowDownWideNarrowIcon;

  return (
    <div
      className="px-2 py-1"
      onKeyDown={(event) => {
        // Let Tab move between controls. The parent menu normally closes on Tab.
        if (event.key === "Tab") event.stopPropagation();
      }}
    >
      <div className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4 gap-y-2 py-1 text-xs">
        <span className="flex items-center gap-2 text-muted-foreground">
          <ArrowDownUpIcon aria-hidden className="size-3.5 max-[350px]:hidden" />
          {sortBy}
        </span>
        <div className="flex min-w-0 items-center gap-1.5">
          <ViewSelect
            onOpen={props.onSelectOpen}
            label={sortBy}
            value={view.sort}
            options={SIDEBAR_THREAD_SORTS}
            labels={sortLabels}
            onChange={(sort) => onViewChange((current) => ({ ...current, sort }))}
          />
          <SharedTooltipTrigger
            label={directionLabel}
            render={
              <Button
                variant="outline"
                size="icon-sm"
                aria-label={directionLabel}
                onClick={() =>
                  onViewChange((current) => ({ ...current, reverseSort: !current.reverseSort }))
                }
              />
            }
          >
            <DirectionIcon aria-hidden />
          </SharedTooltipTrigger>
        </div>
        <span className="flex items-center gap-2 text-muted-foreground">
          <LayersIcon aria-hidden className="size-3.5 max-[350px]:hidden" />
          {groupBy}
        </span>
        <ViewSelect
          onOpen={props.onSelectOpen}
          label={groupBy}
          value={view.groupBy}
          options={SIDEBAR_GROUPINGS}
          labels={groupLabels}
          onChange={(groupBy) => onViewChange((current) => ({ ...current, groupBy }))}
        />
      </div>
      {view.groupBy === "project" && props.folderOrderNote !== null ? (
        <p className="py-1 text-xs text-muted-foreground">{props.folderOrderNote}</p>
      ) : null}
    </div>
  );
}
