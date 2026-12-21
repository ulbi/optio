import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import {
  DEFAULT_PROMPT_TEMPLATE,
  renderPromptTemplate,
  renderTaskFile,
  shellSafeTitle,
  TASK_FILE_PATH,
} from "./prompt-template.js";

describe("shellSafeTitle", () => {
  // The title argument the default template tells the agent to run, as bash reads it.
  const titleAsShellReadsIt = (title: string): string => {
    const prompt = renderPromptTemplate(DEFAULT_PROMPT_TEMPLATE, {
      TASK_TITLE: shellSafeTitle(title),
      BRANCH_NAME: "optio/task-1",
      TASK_ID: "1",
    });
    const line = prompt.split("\n").find((l) => l.includes("pr create --title"))!;
    const arg = line.slice(line.indexOf("--title ") + "--title ".length, line.indexOf(" --body"));
    return execFileSync("bash", ["-c", `printf '%s' ${arg}`], { encoding: "utf8" });
  };

  it("keeps an attacker's title from running in the agent's pr create command", () => {
    for (const title of [
      "$(echo pwned)",
      "`echo pwned`",
      'Fix "quotes" \\ and $HOME',
      'x" ; echo pwned ; echo "',
      "multi\nline\ttitle",
    ]) {
      expect(titleAsShellReadsIt(title)).toBe(title.replace(/\s+/g, " ").trim());
    }
  });

  it("leaves an ordinary title as it is", () => {
    expect(shellSafeTitle("Add retry to the PR watcher")).toBe("Add retry to the PR watcher");
  });
});

describe("renderPromptTemplate", () => {
  it("replaces simple variables", () => {
    const result = renderPromptTemplate("Hello {{NAME}}, task {{ID}}", {
      NAME: "world",
      ID: "123",
    });
    expect(result).toBe("Hello world, task 123");
  });

  it("handles missing variables by replacing with empty string", () => {
    const result = renderPromptTemplate("Hello {{NAME}}", {});
    expect(result).toBe("Hello");
  });

  it("handles if/else blocks with truthy value", () => {
    const result = renderPromptTemplate("{{#if AUTO_MERGE}}merge it{{else}}review it{{/if}}", {
      AUTO_MERGE: "true",
    });
    expect(result).toBe("merge it");
  });

  it("handles if/else blocks with falsy value", () => {
    const result = renderPromptTemplate("{{#if AUTO_MERGE}}merge it{{else}}review it{{/if}}", {
      AUTO_MERGE: "false",
    });
    expect(result).toBe("review it");
  });

  it("handles if/else blocks with empty value", () => {
    const result = renderPromptTemplate("{{#if AUTO_MERGE}}merge it{{else}}review it{{/if}}", {
      AUTO_MERGE: "",
    });
    expect(result).toBe("review it");
  });

  it("handles if block without else", () => {
    const result = renderPromptTemplate("start {{#if SHOW}}visible{{/if}} end", { SHOW: "yes" });
    expect(result).toBe("start visible end");
  });

  it("handles if block without else when falsy", () => {
    const result = renderPromptTemplate("start {{#if SHOW}}visible{{/if}} end", { SHOW: "" });
    expect(result).toBe("start  end");
  });

  it("handles multiple variables and conditionals", () => {
    const template = `Task: {{TASK_TITLE}}
Branch: {{BRANCH_NAME}}
{{#if AUTO_MERGE}}Auto-merge enabled{{else}}Manual review{{/if}}`;
    const result = renderPromptTemplate(template, {
      TASK_TITLE: "Fix bug",
      BRANCH_NAME: "optio/task-123",
      AUTO_MERGE: "true",
    });
    expect(result).toContain("Fix bug");
    expect(result).toContain("optio/task-123");
    expect(result).toContain("Auto-merge enabled");
  });
});

describe("renderTaskFile", () => {
  it("renders a basic task file", () => {
    const result = renderTaskFile({
      taskTitle: "Fix the login bug",
      taskBody: "The login form doesn't validate email format.",
      taskId: "abc-123",
    });
    expect(result).toContain("# Fix the login bug");
    expect(result).toContain("The login form doesn't validate email format.");
    expect(result).toContain("abc-123");
  });

  it("includes ticket source when provided", () => {
    const result = renderTaskFile({
      taskTitle: "Fix bug",
      taskBody: "Description",
      taskId: "abc-123",
      ticketSource: "github",
      ticketUrl: "https://github.com/org/repo/issues/42",
    });
    expect(result).toContain("github");
    expect(result).toContain("https://github.com/org/repo/issues/42");
  });
});

describe("DEFAULT_PROMPT_TEMPLATE", () => {
  it("uses issue reference when ISSUE_NUMBER is provided", () => {
    const result = renderPromptTemplate(DEFAULT_PROMPT_TEMPLATE, {
      TASK_FILE: ".optio/task.md",
      BRANCH_NAME: "optio/task-abc",
      TASK_ID: "abc-123",
      TASK_TITLE: "Fix login bug",
      REPO_NAME: "org/repo",
      AUTO_MERGE: "false",
      ISSUE_NUMBER: "42",
    });
    expect(result).toContain("Closes #42");
    expect(result).not.toContain("Implements task");
  });

  it("falls back to task ID when ISSUE_NUMBER is not provided", () => {
    const result = renderPromptTemplate(DEFAULT_PROMPT_TEMPLATE, {
      TASK_FILE: ".optio/task.md",
      BRANCH_NAME: "optio/task-abc",
      TASK_ID: "abc-123",
      TASK_TITLE: "Fix login bug",
      REPO_NAME: "org/repo",
      AUTO_MERGE: "false",
      ISSUE_NUMBER: "",
    });
    expect(result).toContain("Implements task abc-123");
    expect(result).not.toContain("Closes #");
  });

  it("includes --draft flag when DRAFT_PR is true", () => {
    const result = renderPromptTemplate(DEFAULT_PROMPT_TEMPLATE, {
      TASK_FILE: ".optio/task.md",
      BRANCH_NAME: "optio/task-abc",
      TASK_ID: "abc-123",
      TASK_TITLE: "Fix login bug",
      REPO_NAME: "org/repo",
      AUTO_MERGE: "false",
      DRAFT_PR: "true",
      ISSUE_NUMBER: "",
    });
    expect(result).toContain("--draft");
    expect(result).toContain("opened as a draft");
  });

  it("does not include --draft flag when DRAFT_PR is false", () => {
    const result = renderPromptTemplate(DEFAULT_PROMPT_TEMPLATE, {
      TASK_FILE: ".optio/task.md",
      BRANCH_NAME: "optio/task-abc",
      TASK_ID: "abc-123",
      TASK_TITLE: "Fix login bug",
      REPO_NAME: "org/repo",
      AUTO_MERGE: "false",
      DRAFT_PR: "false",
      ISSUE_NUMBER: "",
    });
    expect(result).not.toContain("--draft");
    expect(result).not.toContain("opened as a draft");
  });

  it("opens the PR as draft and tells the orchestrator's ready flip when DRAFT_UNTIL_READY is true", () => {
    const result = renderPromptTemplate(DEFAULT_PROMPT_TEMPLATE, {
      TASK_FILE: ".optio/task.md",
      BRANCH_NAME: "optio/task-abc",
      TASK_ID: "abc-123",
      TASK_TITLE: "Fix login bug",
      REPO_NAME: "org/repo",
      AUTO_MERGE: "false",
      ISSUE_NUMBER: "",
      DRAFT_UNTIL_READY: "true",
    });
    expect(result.split("\n")).toContain(')" --draft');
    expect(result).toContain("ready for review after the task completes");
    expect(result).not.toContain("A human will review and mark it ready for merge.");
  });

  it("keeps the DRAFT_PR and DRAFT_UNTIL_READY hints mutually exclusive when both are true", () => {
    const result = renderPromptTemplate(DEFAULT_PROMPT_TEMPLATE, {
      TASK_FILE: ".optio/task.md",
      BRANCH_NAME: "optio/task-abc",
      TASK_ID: "abc-123",
      TASK_TITLE: "Fix login bug",
      REPO_NAME: "org/repo",
      AUTO_MERGE: "false",
      ISSUE_NUMBER: "",
      DRAFT_PR: "true",
      DRAFT_UNTIL_READY: "true",
    });
    const closingLines = result.split("\n").filter((l) => l.startsWith(')"'));
    expect(closingLines.filter((l) => l === ')" --draft')).toHaveLength(1);
    const draftHint = result.includes("A human will review and mark it ready for merge.");
    const readyHint = result.includes("ready for review after the task completes");
    expect(draftHint !== readyHint).toBe(true);
    expect(draftHint).toBe(true);
  });

  it("renders byte-identically whether DRAFT_UNTIL_READY is unset, empty or false", () => {
    const base = {
      TASK_FILE: ".optio/task.md",
      BRANCH_NAME: "optio/task-abc",
      TASK_ID: "abc-123",
      TASK_TITLE: "Fix login bug",
      REPO_NAME: "org/repo",
      AUTO_MERGE: "false",
      ISSUE_NUMBER: "",
    };
    const unset = renderPromptTemplate(DEFAULT_PROMPT_TEMPLATE, base);
    expect(renderPromptTemplate(DEFAULT_PROMPT_TEMPLATE, { ...base, DRAFT_UNTIL_READY: "" })).toBe(
      unset,
    );
    expect(
      renderPromptTemplate(DEFAULT_PROMPT_TEMPLATE, { ...base, DRAFT_UNTIL_READY: "false" }),
    ).toBe(unset);
    expect(unset).not.toContain("--draft");
    expect(unset).not.toContain("ready for review after the task completes");
  });

  it("leaves the GitLab merge request command without draft when DRAFT_UNTIL_READY is true", () => {
    const result = renderPromptTemplate(DEFAULT_PROMPT_TEMPLATE, {
      TASK_FILE: ".optio/task.md",
      BRANCH_NAME: "optio/task-abc",
      TASK_ID: "abc-123",
      TASK_TITLE: "Fix login bug",
      REPO_NAME: "org/repo",
      AUTO_MERGE: "false",
      ISSUE_NUMBER: "",
      GIT_PLATFORM_GITLAB: "true",
      DRAFT_UNTIL_READY: "true",
    });
    const mrLine = result.split("\n").find((l) => l.includes("glab mr create"))!;
    expect(mrLine).not.toContain("--draft");
  });
});

describe("PLANNING_MODE in DEFAULT_PROMPT_TEMPLATE", () => {
  it("includes planning mode instructions when PLANNING_MODE is truthy", () => {
    const result = renderPromptTemplate(DEFAULT_PROMPT_TEMPLATE, {
      TASK_FILE: ".optio/task.md",
      BRANCH_NAME: "optio/task-abc",
      TASK_ID: "abc-123",
      TASK_TITLE: "Fix login bug",
      REPO_NAME: "org/repo",
      AUTO_MERGE: "false",
      ISSUE_NUMBER: "",
      PLANNING_MODE: "true",
    });
    expect(result).toContain("PLANNING MODE");
    expect(result).toContain("DO NOT create/modify source files");
    expect(result).toContain("implementation plan");
  });

  it("does not include planning mode instructions when PLANNING_MODE is empty", () => {
    const result = renderPromptTemplate(DEFAULT_PROMPT_TEMPLATE, {
      TASK_FILE: ".optio/task.md",
      BRANCH_NAME: "optio/task-abc",
      TASK_ID: "abc-123",
      TASK_TITLE: "Fix login bug",
      REPO_NAME: "org/repo",
      AUTO_MERGE: "false",
      ISSUE_NUMBER: "",
      PLANNING_MODE: "",
    });
    expect(result).not.toContain("PLANNING MODE");
    expect(result).not.toContain("DO NOT create/modify source files");
  });

  it("does not include planning mode instructions when PLANNING_MODE is not set", () => {
    const result = renderPromptTemplate(DEFAULT_PROMPT_TEMPLATE, {
      TASK_FILE: ".optio/task.md",
      BRANCH_NAME: "optio/task-abc",
      TASK_ID: "abc-123",
      TASK_TITLE: "Fix login bug",
      REPO_NAME: "org/repo",
      AUTO_MERGE: "false",
      ISSUE_NUMBER: "",
    });
    expect(result).not.toContain("PLANNING MODE");
  });
});

describe("CodeCommit branch in DEFAULT_PROMPT_TEMPLATE", () => {
  it("uses aws codecommit create-pull-request when GIT_PLATFORM_CODECOMMIT is set", () => {
    const result = renderPromptTemplate(DEFAULT_PROMPT_TEMPLATE, {
      TASK_FILE: ".optio/task.md",
      BRANCH_NAME: "optio/task-abc",
      TASK_ID: "abc-123",
      TASK_TITLE: "Fix login bug",
      REPO_NAME: "MyRepo",
      CODECOMMIT_REPO: "MyRepo",
      BASE_BRANCH: "main",
      AUTO_MERGE: "false",
      ISSUE_NUMBER: "",
      GIT_PLATFORM_CODECOMMIT: "true",
    });
    expect(result).toContain("aws codecommit create-pull-request");
    expect(result).toContain("repositoryName=MyRepo");
    expect(result).toContain("sourceReference=optio/task-abc");
    expect(result).toContain("destinationReference=main");
    expect(result).not.toContain("gh pr create");
    expect(result).not.toContain("glab mr create");
  });

  it("falls back to gh when neither codecommit nor gitlab is set", () => {
    const result = renderPromptTemplate(DEFAULT_PROMPT_TEMPLATE, {
      TASK_FILE: ".optio/task.md",
      BRANCH_NAME: "optio/task-abc",
      TASK_ID: "abc-123",
      TASK_TITLE: "Fix login bug",
      REPO_NAME: "org/repo",
      AUTO_MERGE: "false",
      ISSUE_NUMBER: "",
    });
    expect(result).toContain("gh pr create");
    expect(result).not.toContain("aws codecommit");
    expect(result).not.toContain("glab mr create");
  });
});

describe("TASK_FILE_PATH", () => {
  it("is a relative path", () => {
    expect(TASK_FILE_PATH).not.toMatch(/^\//);
    expect(TASK_FILE_PATH).toContain(".optio/");
  });
});
