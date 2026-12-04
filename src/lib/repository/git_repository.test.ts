import Repository from "./repository.ts";

import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import * as path from "@std/path";
import { stub } from "@std/testing/mock";
import { GitRepository } from "./git_repository.ts";
import GitUtils from "../utils/git_utils.ts";
import OsUtils from "../os/os_utils.ts";
import LevainAsserts from "../test/levain_asserts.ts";
import TestHelper from "../test/test_helper.ts";

Deno.test("GitRepository should have a name", () => {
  const repo = getRepo();

  assertEquals(repo.name, "GitRepo");
});
const gitRootUrl = "https://github.com/jmoalves/levain-pkgs.git";
Deno.test("GitRepository should have a absoluteURI", () => {
  const repo = getRepo();

  assertEquals(repo.absoluteURI, gitRootUrl);
});
Deno.test("GitRepository should have a description", () => {
  const repo = getRepo();

  assertEquals(repo.describe(), `GitRepo (https://github.com/jmoalves/levain-pkgs.git)`);
});
Deno.test({
  name: "GitRepository should throw an error when root url is invalid",
  fn: async () => {
    const rootUrl = "thisFolderDoesNotExist";
    await assertRejects(
      async () => {
        const repo = await getRepo(rootUrl);
        await repo.init();
      },
      Error,
      `Invalid git url - ${rootUrl}`,
    );
  },
});
//
// List
//
Deno.test("GitRepository should list packages from git url", async () => {
  const localGitRepo = await TestHelper.createLocalGitRepo({
    "recipes/git.levain.yaml": "version: 1.0.0\n",
    "recipes/deno.levain.yaml": "version: 1.0.0\n",
    "recipes/maven-3.6.levain.yaml": "version: 3.6.3\n",
    "recipes/openjdk-11.levain.yaml": "version: 11.0.0\n",
  });
  const repo = await getInitedRepo(localGitRepo);

  const packages = repo.listPackages();

  LevainAsserts.assertContainsPackageNames(packages, [
    "git",
    "deno",
    "maven-3.6",
    "openjdk-11",
  ]);
});

Deno.test("GitRepository should skip git update within TTL and update when TTL is 0", async () => {
  const localGitRepo = await TestHelper.createLocalGitRepo({
    "recipes/git.levain.yaml": "version: 1.0.0\n",
  });
  const config = TestHelper.getConfig();
  const prevTtl = Deno.env.get("LEVAIN_GIT_UPDATE_TTL_SECONDS");

  // First init clones the repository
  const repo1 = new GitRepository(config, localGitRepo);
  await repo1.init();

  const updateStub = stub(GitUtils.prototype, "update", () => Promise.resolve());
  try {
    // Within default 60s TTL -> update is skipped
    Deno.env.delete("LEVAIN_GIT_UPDATE_TTL_SECONDS");
    const repo2 = new GitRepository(config, localGitRepo);
    await repo2.init();
    assertEquals(updateStub.calls.length, 0);

    // forceRefresh=true (e.g. `levain update`) bypasses TTL
    const repoForced = new GitRepository(config, localGitRepo, false, true);
    await repoForced.init();
    assertEquals(updateStub.calls.length, 1);

    // With TTL=0 -> update is executed
    Deno.env.set("LEVAIN_GIT_UPDATE_TTL_SECONDS", "0");
    const repo3 = new GitRepository(config, localGitRepo);
    await repo3.init();
    assertEquals(updateStub.calls.length, 2);

    // Invalid TTL falls back to default (60s -> skips update)
    Deno.env.set("LEVAIN_GIT_UPDATE_TTL_SECONDS", "invalid");
    assertEquals(GitRepository.updateTtlSeconds(), GitRepository.DEFAULT_UPDATE_TTL_SECONDS);
    Deno.env.set("LEVAIN_GIT_UPDATE_TTL_SECONDS", "-5");
    assertEquals(GitRepository.updateTtlSeconds(), GitRepository.DEFAULT_UPDATE_TTL_SECONDS);
  } finally {
    updateStub.restore();
    if (prevTtl === undefined) {
      Deno.env.delete("LEVAIN_GIT_UPDATE_TTL_SECONDS");
    } else {
      Deno.env.set("LEVAIN_GIT_UPDATE_TTL_SECONDS", prevTtl);
    }
  }
});
//
// helpers
//
async function getInitedRepo(rootDir: string): Promise<Repository> {
  const repo = getRepo(rootDir);
  await repo.init();
  return repo;
}

function getRepo(rootDir: string = gitRootUrl) {
  return new GitRepository(TestHelper.getConfig(), rootDir);
}

Deno.test("GitRepository throws before init, handles stale TTL, ignores update error, and supports resolvePackage and reload", async () => {
  const uninited = getRepo();
  assertThrows(() => uninited.listPackages(), Error, "GitRepo not loaded");
  assertThrows(() => uninited.resolvePackage("git"), Error, "GitRepo not loaded");

  const localGitRepo = await TestHelper.createLocalGitRepo({
    "recipes/git.levain.yaml": "version: 1.0.0\n",
  });
  const config = TestHelper.getConfig();
  const repo = new GitRepository(config, localGitRepo);
  await repo.init();
  assertEquals(repo.resolvePackage("git")?.name, "git");
  await repo.reload();

  // Age HEAD/FETCH_HEAD past TTL so isWithinUpdateTtl returns false, and verify update errors are ignored
  const localDir = path.resolve(config.configPaths.levainConfigDir, "gitRepos", GitUtils.localBaseDir(localGitRepo));
  const oldDate = new Date(Date.now() - 5 * 60 * 1000);
  for (const marker of ["FETCH_HEAD", "HEAD"]) {
    const markerPath = path.join(localDir, ".git", marker);
    try {
      Deno.utimeSync(markerPath, oldDate, oldDate);
    } catch {
      // FETCH_HEAD may not exist on fresh clone
    }
  }

  const failingUpdateStub = stub(GitUtils.prototype, "update", () => Promise.reject(new Error("offline")));
  try {
    const repo2 = new GitRepository(config, localGitRepo);
    await repo2.init();
    assertEquals(failingUpdateStub.calls.length, 1);
    assertEquals(repo2.resolvePackage("git")?.name, "git");

    // Missing markers (.git removed) also triggers update
    await Deno.remove(path.join(localDir, ".git"), { recursive: true });
    const repo3 = new GitRepository(config, localGitRepo);
    await repo3.init();
    assertEquals(failingUpdateStub.calls.length, 2);
  } finally {
    failingUpdateStub.restore();
  }
});

Deno.test("GitRepository updates cleanly after remote git push --force on a tracked branch (#239)", async () => {
  const root = TestHelper.getNewTempDir();
  const remote = path.join(root, "recipes.git");
  const work = path.join(root, "work");
  const remoteUrl = `${path.toFileUrl(remote).href}#beta`;

  await OsUtils.runAndLog(["git", "init", "--bare", "--initial-branch=beta", remote]);
  await OsUtils.runAndLog(["git", "clone", remote, work]);
  await OsUtils.runAndLog(["git", "config", "user.email", "test@example.org"], work);
  await OsUtils.runAndLog(["git", "config", "user.name", "Test"], work);

  await Deno.mkdir(path.join(work, "recipes"), { recursive: true });
  await Deno.writeTextFile(path.join(work, "recipes", "alpha.levain.yaml"), "version: 1.0.0\n");
  await Deno.writeTextFile(path.join(work, "recipes", "legacy.levain.yaml"), "version: 1.0.0\n");
  await OsUtils.runAndLog(["git", "add", "."], work);
  await OsUtils.runAndLog(["git", "commit", "-m", "initial recipes"], work);
  await OsUtils.runAndLog(["git", "push", "-u", "origin", "beta"], work);

  const config = TestHelper.getConfig();
  const repo1 = new GitRepository(config, remoteUrl);
  await repo1.init();
  assertEquals(repo1.resolvePackage("alpha")?.version?.versionNumber, "1.0.0");
  assertEquals(repo1.resolvePackage("legacy")?.version?.versionNumber, "1.0.0");
  assertEquals(repo1.resolvePackage("gamma"), undefined);

  // Rewrite history on remote (amend + force push) removing legacy and adding gamma
  await Deno.writeTextFile(path.join(work, "recipes", "alpha.levain.yaml"), "version: 2.0.0\n");
  await Deno.remove(path.join(work, "recipes", "legacy.levain.yaml"));
  await Deno.writeTextFile(path.join(work, "recipes", "gamma.levain.yaml"), "version: 1.0.0\n");
  await OsUtils.runAndLog(["git", "add", "-A"], work);
  await OsUtils.runAndLog(["git", "commit", "--amend", "-m", "rebased recipes"], work);
  await OsUtils.runAndLog(["git", "push", "--force"], work);

  // Simulate a subsequent Levain invocation (fresh Config pointing to the same levainHome) with forceRefresh
  const config2 = TestHelper.getConfig({ levainHome: config.configPaths.levainHome });
  const repo2 = new GitRepository(config2, remoteUrl, false, true);
  await repo2.init();
  assertEquals(repo2.resolvePackage("alpha")?.version?.versionNumber, "2.0.0");
  assertEquals(repo2.resolvePackage("legacy"), undefined);
  assertEquals(repo2.resolvePackage("gamma")?.version?.versionNumber, "1.0.0");
});
