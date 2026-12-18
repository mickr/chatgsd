// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import type * as ProjectsService from "../../services/projects";
import type { Project } from "../../services/projects";
import { TooltipProvider } from "../ui";
import { ProjectsSection } from "./ProjectsSection";

const handbookContents = (): ProjectsService.FolderContents => ({
  files: [
    { id: "guides/setup/install", modified: 1_700_000_000 },
    { id: "guides/style", modified: 1_600_000_000 },
    { id: "readme", modified: 1_650_000_000 },
  ],
  folders: ["guides", "guides/drafts", "guides/setup"],
});
const state = vi.hoisted(() => ({
  selection: null as string | null,
  projects: [] as unknown[],
  changed: null as ((projects: unknown[]) => void) | null,
  contents: null as unknown as ProjectsService.FolderContents,
}));
vi.mock("../../context/NotesContext", () => ({
  useOptionalNotes: () => ({ selectedNoteId: state.selection }),
}));
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(() => Promise.resolve()) }));
vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(() => Promise.resolve(["/Users/sam/code/app/docs", "/Volumes/Work/specs"])),
}));
vi.mock("../../services/projects", async (original) => ({
  ...(await original<typeof ProjectsService>()),
  listProjects: vi.fn(() => Promise.resolve(state.projects)),
  onProjectsChanged: vi.fn((handler: (projects: unknown[]) => void) => {
    state.changed = handler;
    return Promise.resolve(() => {});
  }),
  createProject: vi.fn(() => Promise.resolve()),
  addFolder: vi.fn(() => Promise.resolve()),
  removeFolder: vi.fn(() => Promise.resolve()),
  folderContents: vi.fn(() => Promise.resolve(state.contents)),
  openFile: vi.fn(() => Promise.resolve()),
  createNote: vi.fn(() => Promise.resolve("project:Client Work/handbook/guides/Untitled")),
  addFiles: vi.fn(() =>
    Promise.resolve(["project:Client Work/handbook/docs", "project:Client Work/handbook/specs"]),
  ),
}));
const projects = await import("../../services/projects");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let container: HTMLDivElement;

const handbook: Project = {
  id: "p1",
  name: "Client Work",
  folders: [
    { label: "handbook", path: "/Users/sam/code/app/handbook", missing: false },
    { label: "archive", path: "/Volumes/Old/archive", missing: true },
  ],
};

async function render(list: Project[]) {
  state.projects = list;
  await act(async () =>
    root.render(
      <TooltipProvider>
        <ProjectsSection />
      </TooltipProvider>,
    ),
  );
}
const row = (text: string) =>
  [...container.querySelectorAll<HTMLElement>('[role="button"]')].find((entry) =>
    entry.textContent?.includes(text),
  )!;
const click = (element: HTMLElement) => act(async () => element.click());

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  state.selection = null;
  state.contents = handbookContents();
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
});

it("explains projects when there are none", async () => {
  await render([]);
  expect(container.textContent).toContain("Link folders from anywhere on your Mac");
});

it("links a local repository and expands the Markdown tree, omitting code-only folders", async () => {
  await render([]);
  await click(container.querySelector<HTMLElement>('[aria-label="Add Git repository"]')!);
  vi.mocked(open).mockResolvedValueOnce("/work/book");
  vi.mocked(invoke).mockResolvedValueOnce({ projectId: "p2", path: "/work/book" });
  await click(document.querySelector<HTMLElement>("#local-repository")!);
  expect(invoke).toHaveBeenCalledWith("projects_add_repository", { path: "/work/book", id: null, url: null });
  await act(async () => state.changed!([{
    id: "p2", name: "book", folders: [{ label: "book", path: "/work/book", repository: true, missing: false }],
  }]));
  expect(row("readme")).toBeTruthy();
  await click(row("guides"));
  expect(row("style")).toBeTruthy();
  expect(row("drafts")).toBeUndefined();
  expect(container.querySelector('[aria-label="Git changes for book"]')).toBeTruthy();
});

it("asks where to clone a pasted GitHub URL and keeps it editable on failure", async () => {
  await render([]);
  await click(container.querySelector<HTMLElement>('[aria-label="Add Git repository"]')!);
  const input = document.querySelector<HTMLInputElement>("#github-repository")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, " https://github.com/example/book ");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const clone = [...document.querySelectorAll("button")].find((button) => button.textContent === "Clone to…")!;
  vi.mocked(open).mockResolvedValueOnce(null);
  await click(clone);
  expect(invoke).not.toHaveBeenCalled();
  vi.mocked(open).mockResolvedValueOnce("/work");
  vi.mocked(invoke).mockRejectedValueOnce("Folder already exists.");
  await click(clone);
  expect(invoke).toHaveBeenCalledWith("projects_add_repository", {
    id: null, path: "/work", url: "https://github.com/example/book",
  });
  expect(document.querySelector('[role="alert"]')?.textContent).toBe("Folder already exists.");
  expect(input.value.trim()).toBe("https://github.com/example/book");
  expect(input.disabled).toBe(false);
});

it("shows each linked folder's place, file count and last change without opening it", async () => {
  await render([handbook]);

  const folder = row("handbook");
  expect(folder.textContent).toContain("3");
  expect(folder.textContent).toContain("~/code/app/handbook");
  expect(folder.textContent).toMatch(/Changed .*2023/);
  expect(folder.title).toBe("/Users/sam/code/app/handbook");
  expect(container.textContent).not.toContain("readme");

  expect(row("archive").textContent).toContain("Not found · /Volumes/Old/archive");
  expect(projects.folderContents).toHaveBeenCalledTimes(1);
  expect(projects.folderContents).toHaveBeenCalledWith("p1", "handbook");
});

it("marks the active document in a nested project folder", async () => {
  state.selection = "project:Client Work/handbook/guides/style";
  await render([handbook]);
  await click(row("handbook"));
  await click(row("guides"));
  expect(row("style").getAttribute("aria-current")).toBe("page");
  expect(row("readme").hasAttribute("aria-current")).toBe(false);
});

it("opens a linked folder into its tree and opens a file by its project ID", async () => {
  await render([handbook]);

  await click(row("handbook"));
  expect(projects.folderContents).toHaveBeenCalledTimes(2);
  expect(row("readme")).toBeTruthy();
  expect(container.textContent).not.toContain("style");

  await click(row("guides"));
  await click(row("style"));
  expect(projects.openFile).toHaveBeenCalledWith("project:Client Work/handbook/guides/style");

  await click(row("setup"));
  await click(row("install"));
  expect(projects.openFile).toHaveBeenLastCalledWith(
    "project:Client Work/handbook/guides/setup/install",
  );
});

it("creates a note in a subfolder, shows it and opens it for editing", async () => {
  await render([handbook]);
  await click(row("handbook"));
  expect(container.textContent).not.toContain("style");

  await click(row("guides").querySelector<HTMLElement>('[aria-label="New Note"]')!);

  expect(projects.createNote).toHaveBeenCalledWith("p1", "handbook", "guides");
  expect(projects.folderContents).toHaveBeenCalledTimes(3);
  expect(row("style")).toBeTruthy();
  expect(projects.openFile).toHaveBeenCalledWith("project:Client Work/handbook/guides/Untitled");
});

it("creates the first note in an empty subfolder and opens it", async () => {
  const created = "project:Client Work/handbook/guides/drafts/Untitled";
  vi.mocked(projects.createNote).mockImplementationOnce(async () => {
    state.contents = {
      ...state.contents,
      files: [...state.contents.files, { id: "guides/drafts/Untitled", modified: 1_700_000_100 }],
    };
    return created;
  });
  await render([handbook]);
  await click(row("handbook"));
  await click(row("guides"));
  expect(row("drafts")).toBeTruthy();

  await click(row("drafts").querySelector<HTMLElement>('[aria-label="New Note"]')!);

  expect(projects.createNote).toHaveBeenCalledWith("p1", "handbook", "guides/drafts");
  expect(row("Untitled")).toBeTruthy();
  expect(projects.openFile).toHaveBeenCalledWith(created);
});

it("adds picked markdown files to a linked folder without opening a window for each", async () => {
  await render([handbook]);

  await act(async () => {
    row("handbook").dispatchEvent(
      new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 }),
    );
  });
  const item = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (entry) => entry.textContent === "Add Markdown Files…",
  )!;
  await click(item);

  expect(projects.addFiles).toHaveBeenCalledWith("p1", "handbook", "", [
    "/Users/sam/code/app/docs",
    "/Volumes/Work/specs",
  ]);
  expect(projects.openFile).not.toHaveBeenCalled();
  expect(toast.success).toHaveBeenCalledWith("Added 2 notes to handbook");
  expect(row("readme")).toBeTruthy();
});

it("adds every folder picked, and follows changes the backend announces", async () => {
  await render([{ id: "p2", name: "Research", folders: [] }]);

  await click(
    [...container.querySelectorAll("button")].find((entry) => entry.textContent === "Add folders…")!,
  );
  expect(projects.addFolder).toHaveBeenNthCalledWith(1, "p2", "/Users/sam/code/app/docs");
  expect(projects.addFolder).toHaveBeenNthCalledWith(2, "p2", "/Volumes/Work/specs");

  await act(async () => state.changed!([handbook]));
  expect(row("Client Work")).toBeTruthy();
  expect(container.textContent).not.toContain("Research");
});

it("creates a project from the name dialog", async () => {
  await render([]);

  await click(container.querySelector<HTMLElement>('[aria-label="New Project"]')!);
  const input = document.body.querySelector<HTMLInputElement>('input[placeholder="Project name"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Research");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });

  expect(projects.createProject).toHaveBeenCalledWith("Research");
});

describe("resizing", () => {
  const handle = () => container.querySelector<HTMLElement>('[aria-label="Resize projects"]')!;
  const section = () => handle().parentElement!;
  const pointer = (type: string, clientY: number) =>
    act(async () => {
      handle().dispatchEvent(new MouseEvent(type, { clientY, bubbles: true }));
    });
  const key = (name: string, shiftKey = false) =>
    act(async () => {
      handle().dispatchEvent(new KeyboardEvent("keydown", { key: name, shiftKey, bubbles: true }));
    });

  // jsdom lays nothing out: the sidebar is 800px tall and the section 200px.
  beforeEach(async () => {
    HTMLElement.prototype.setPointerCapture = vi.fn();
    HTMLElement.prototype.releasePointerCapture = vi.fn();
    await render([handbook]);
    Object.defineProperty(section().parentElement!, "clientHeight", { value: 800 });
    Object.defineProperty(section(), "offsetHeight", { value: 200, configurable: true });
  });

  it("sizes to its content until the top edge is dragged, then keeps the height", async () => {
    expect(section().style.height).toBe("");

    await pointer("pointerdown", 500);
    await pointer("pointermove", 380);
    expect(section().style.height).toBe("320px");
    expect(localStorage.getItem("scratch:projectsHeight")).toBeNull();
    await pointer("pointerup", 380);
    expect(localStorage.getItem("scratch:projectsHeight")).toBe("320");

    act(() => root.unmount());
    root = createRoot(container);
    await render([handbook]);
    expect(section().style.height).toBe("320px");
  });

  it("stops at a usable minimum and leaves room for the notes list", async () => {
    await pointer("pointerdown", 500);
    await pointer("pointermove", 900);
    expect(section().style.height).toBe("96px");
    await pointer("pointermove", -400);
    expect(section().style.height).toBe("600px");
    await pointer("pointerup", -400);
  });

  it("ignores a click, resizes from the keyboard and resets on double-click", async () => {
    await pointer("pointerdown", 500);
    await pointer("pointermove", 499);
    await pointer("pointerup", 499);
    expect(section().style.height).toBe("");

    await key("ArrowUp");
    expect(section().style.height).toBe("216px");
    await key("ArrowDown", true);
    expect(section().style.height).toBe("136px");

    await act(async () => {
      handle().dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    });
    expect(section().style.height).toBe("");
    expect(localStorage.getItem("scratch:projectsHeight")).toBeNull();
  });

  it("has no handle, and no fixed height, while the section is collapsed", async () => {
    await key("ArrowUp");
    await click([...container.querySelectorAll("button")].find((entry) => entry.textContent?.startsWith("Projects"))!);
    expect(container.querySelector('[aria-label="Resize projects"]')).toBeNull();
    expect(container.querySelector<HTMLElement>(".border-t")!.style.height).toBe("");
  });
});
