// fork: sidebar filter and sort, see FORK.md.
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SidebarProvider } from "../ui/sidebar";
import { SidebarFilterMenu } from "./SidebarFilterMenu";
import { DEFAULT_SIDEBAR_VIEW, clearSidebarViewFilters } from "./sidebarView";

function TestMenu({ onAddProject }: { onAddProject: () => void }) {
  const [view, setView] = useState(DEFAULT_SIDEBAR_VIEW);
  return (
    <SidebarProvider defaultOpen>
      <SidebarFilterMenu
        view={view}
        onViewChange={setView}
        folderOrderNote={null}
        projects={[]}
        projectKeys={[]}
        onProjectKeysChange={vi.fn()}
        onProjectSettings={vi.fn()}
        onAddProject={onAddProject}
        tags={[{ value: "mine", count: 3 }]}
        statuses={[]}
        pinned={[]}
        pullRequests={[]}
        machines={[]}
        filterCount={view.tags.length}
        onClear={() => setView(clearSidebarViewFilters)}
      />
    </SidebarProvider>
  );
}

it("offers Add project in its Project menu, as upstream's folder picker does", async () => {
  const onAddProject = vi.fn();
  await using screen = await render(<TestMenu onAddProject={onAddProject} />);

  await screen.getByTestId("sidebar-filter-button").click();
  await page.getByRole("menuitem", { name: /^Project/ }).click();
  await page.getByRole("menuitem", { name: "Add project" }).click();

  expect(onAddProject).toHaveBeenCalledOnce();
});

it("keeps ordering and grouping when clearing filters from the same popup", async () => {
  await using screen = await render(<TestMenu onAddProject={vi.fn()} />);
  const trigger = screen.getByTestId("sidebar-filter-button");
  await trigger.click();
  const sort = page.getByRole("combobox", { name: "Sort by" });
  const group = page.getByRole("combobox", { name: "Group by" });
  await page.getByRole("textbox").click();
  await userEvent.keyboard("{Shift>}{Tab}{Tab}{Tab}{/Shift}");
  await expect.element(sort).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}");
  await page.getByRole("option", { name: "Needs me" }).click();
  await page.getByRole("button", { name: /^Needs me first/ }).click();
  await group.click();
  await page.getByRole("option", { name: "Status" }).click();
  await expect.element(screen.getByTestId("sidebar-filter-count")).not.toBeInTheDocument();
  await page.getByRole("menuitem", { name: /^Tag/ }).click();
  await page.getByRole("menuitemcheckbox", { name: /mine/ }).click();
  await expect.element(screen.getByTestId("sidebar-filter-count")).toHaveTextContent("1");
  await page.getByRole("menuitem", { name: "Clear filters" }).click();
  await trigger.click();
  await expect.element(screen.getByTestId("sidebar-filter-count")).not.toBeInTheDocument();
  await expect.element(sort).toHaveTextContent("Needs me");
  await expect.element(group).toHaveTextContent("Status");
  await expect.element(page.getByRole("button", { name: /^Needs me last/ })).toBeVisible();
});
