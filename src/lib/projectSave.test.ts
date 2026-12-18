import { expect, it } from "vitest";
import { projectMarkdown } from "./projectSave";

it("preserves a project file's newline convention through visual edits", () => {
  expect(projectMarkdown("# A\n\nNew", "# A\n\nOld\n", false)).toBe("# A\n\nNew\n");
  expect(projectMarkdown("# A\n\nNew", "# A\n\nOld", false)).toBe("# A\n\nNew");
  expect(projectMarkdown("# A\n\nNew\n", "# A\r\n\r\nOld\r\n", false)).toBe("# A\r\n\r\nNew\r\n");
  expect(projectMarkdown("", "Old\n", false)).toBe("");
});

it("allows explicit source edits to add or remove a terminating newline", () => {
  expect(projectMarkdown("New", "Old\n", true)).toBe("New");
  expect(projectMarkdown("# A\n\nNew\n", "# A\r\n\r\nOld", true)).toBe("# A\r\n\r\nNew\r\n");
});
