import { Suspense } from "react";
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor, act } from "@testing-library/react";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
  usePathname: () => "/repos/repo-1",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/components/shared-directories-section", () => ({
  SharedDirectoriesSection: () => null,
}));
vi.mock("@/components/connections/connected-by-default", () => ({
  ConnectedByDefault: () => null,
}));

const getRepo = vi.fn();
const updateRepo = vi.fn();
vi.mock("@/lib/api-client", () => ({
  api: {
    getRepo: (...a: unknown[]) => getRepo(...a),
    updateRepo: (...a: unknown[]) => updateRepo(...a),
    getRepoAgentPolicy: () => Promise.resolve(null),
    deleteRepo: vi.fn(),
    listSessions: () => Promise.resolve({ sessions: [], activeCount: 0 }),
    listRepoMcpServers: () => Promise.resolve({ servers: [] }),
    listSkills: () => Promise.resolve({ skills: [] }),
    listRepoConnections: () => Promise.resolve({ connections: [] }),
    getBuiltinDefault: () => Promise.resolve({ template: "" }),
  },
}));

import RepoDetailPage from "./page";

const baseRepo = {
  id: "repo-1",
  fullName: "owner/repo",
  repoUrl: "https://github.com/owner/repo",
  defaultBranch: "main",
  isPrivate: true,
  autoMerge: false,
  cautiousMode: false,
  draftGatedReview: false,
  maxAutoRereviews: null,
  externalReviewMode: "on_pr_post",
  externalReviewFilters: {},
  defaultPodScope: "repo",
};

async function renderPage() {
  const params = Promise.resolve({ id: "repo-1" });
  await act(async () => {
    render(
      <Suspense fallback={<div>loading</div>}>
        <RepoDetailPage params={params} />
      </Suspense>,
    );
  });
}

beforeEach(() => {
  getRepo.mockReset().mockResolvedValue({ repo: { ...baseRepo } });
  updateRepo.mockReset().mockResolvedValue({ repo: { ...baseRepo } });
});

afterEach(() => {
  cleanup();
});

describe("Repo detail draft-gated review settings", () => {
  it("shows the switch and auto re-review limit prefilled from the loaded repo", async () => {
    getRepo.mockResolvedValue({
      repo: { ...baseRepo, draftGatedReview: true, maxAutoRereviews: 5 },
    });
    await renderPage();
    const toggle = await screen.findByRole("checkbox", {
      name: /Review only when ready for review/,
    });
    expect(toggle).toBeChecked();
    const limit = screen.getByLabelText("Auto re-reviews per PR") as HTMLInputElement;
    expect(limit.value).toBe("5");
    expect(
      screen.getByText(
        /implementation instance keeps PRs draft while work is in progress and marks them ready when a run finishes successfully/,
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/review instance starts reviews only for PRs that are ready for review/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Cautious Mode takes precedence/)).not.toBeInTheDocument();
  });

  it("sends both fields when saving", async () => {
    await renderPage();
    const toggle = await screen.findByRole("checkbox", {
      name: /Review only when ready for review/,
    });
    fireEvent.click(toggle);
    fireEvent.change(screen.getByLabelText("Auto re-reviews per PR"), {
      target: { value: "7" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Save Settings/ }));
    await waitFor(() =>
      expect(updateRepo).toHaveBeenCalledWith(
        "repo-1",
        expect.objectContaining({ draftGatedReview: true, maxAutoRereviews: 7 }),
      ),
    );
  });

  it("sends null when the auto re-review limit is empty", async () => {
    getRepo.mockResolvedValue({ repo: { ...baseRepo, maxAutoRereviews: 4 } });
    await renderPage();
    const limit = await screen.findByLabelText("Auto re-reviews per PR");
    fireEvent.change(limit, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: /Save Settings/ }));
    await waitFor(() =>
      expect(updateRepo).toHaveBeenCalledWith(
        "repo-1",
        expect.objectContaining({ draftGatedReview: false, maxAutoRereviews: null }),
      ),
    );
  });

  it("warns when cautious mode and draft-gated review are both enabled", async () => {
    getRepo.mockResolvedValue({
      repo: { ...baseRepo, cautiousMode: true, draftGatedReview: true },
    });
    await renderPage();
    expect(await screen.findByText(/Cautious Mode takes precedence/)).toBeInTheDocument();
    expect(screen.getByText(/never marks a PR ready/)).toBeInTheDocument();
    expect(screen.queryByText(/has no effect/)).not.toBeInTheDocument();
  });

  it("shows no warning when only cautious mode is set", async () => {
    getRepo.mockResolvedValue({ repo: { ...baseRepo, cautiousMode: true } });
    await renderPage();
    await screen.findByRole("checkbox", { name: /Review only when ready for review/ });
    expect(screen.queryByText(/Cautious Mode takes precedence/)).not.toBeInTheDocument();
  });
});
