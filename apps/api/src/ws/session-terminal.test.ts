import { describe, expect, it } from "vitest";

import { buildSessionTerminalSetupScript } from "./session-terminal.js";

const script = () =>
  buildSessionTerminalSetupScript("/workspace/worktree-1", "optio/work-1");

describe("the session terminal setup script", () => {
  it("registers the credential helper before the fetch and verifies it", () => {
    const s = script();
    const fetch = "git fetch origin";
    const atFetch = s.indexOf(fetch);
    const register =
      "git config --file /workspace/repo/.git/config --replace-all credential.helper '/usr/local/bin/optio-git-credential'";
    expect(s).toContain(register);
    expect(s.indexOf(register)).toBeLessThan(atFetch);
    const verify =
      "[ \"$(git config --file /workspace/repo/.git/config --get-all credential.helper)\" = '/usr/local/bin/optio-git-credential' ] || { echo \"[optio] WARN: credential helper not configured; fetch may fail\" >&2; }";
    expect(s).toContain(verify);
    expect(s.indexOf(verify)).toBeLessThan(atFetch);
  });

  it("registers the helper behind its env and binary checks, never without them", () => {
    const s = script();
    expect(s).toContain(
      "if [ -n \"${OPTIO_GIT_CREDENTIAL_URL:-}\" ] && [ -f /usr/local/bin/optio-git-credential ]; then",
    );
  });

  it("warns on STDOUT when the helper cannot be registered, instead of swallowing the fetch error", () => {
    const s = script();
    expect(s).toContain(
      "else echo \"[optio] WARN: cannot set up git credential helper; fetch may fail\" >&2; fi",
    );
  });

  it("does not die on a failed fetch; it warns and continues from local HEAD", () => {
    const s = script();
    const guard = "if ! git fetch origin; then echo \"[optio] WARN: git fetch failed; continuing from local HEAD\" >&2; fi";
    expect(s).toContain(guard);
    // A failed fetch must not abort the setup: the worktree is still created.
    const atWorktree = s.indexOf("git worktree add");
    expect(atWorktree).toBeGreaterThan(s.indexOf(guard));
  });
});
