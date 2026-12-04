import * as log from "@std/log";
import * as path from "@std/path";

import ExtraBin from "../paths/extra_bin.ts";
import OsUtils from "../os/os_utils.ts";
import { Timer } from "../timer.ts";

import ConsoleFeedback from "./console_feedback.ts";
import t from "../i18n.ts";

export interface GitUpdateOptions {
  /**
   * Treat `workingDir` as a Levain-managed read-only mirror: discard any local
   * divergence, uncommitted edits, or untracked files so the working tree matches
   * `FETCH_HEAD` exactly (handles `git push --force` / rebased remote branches).
   */
  discardLocalChanges?: boolean;
  /**
   * Fetch with `--depth 1` to keep managed mirror clones lightweight even after
   * remote history rewrites.
   */
  shallow?: boolean;
  /**
   * Fallback branch name when the local clone has no upstream and is in detached HEAD.
   */
  branch?: string;
}

export default class GitUtils {
  static readonly GIT_REG_EXP = /(?<url>.*\.git)(:?#(?<branch>.+))?$/;
  static readonly GITHUB_REG_EXP = /^(git@.*:|https:\/\/.*\/)(?<user>[^/]+)\/(?<repo>[^.]+)\.git$/;

  readonly gitCmd: string;

  readonly feedback = new ConsoleFeedback();

  constructor(gitCmd?: string) {
    this.gitCmd = gitCmd ?? GitUtils.resolveGitCommand();
  }

  static resolveGitCommand(): string {
    const systemGit = OsUtils.findInPath("git", [".EXE", ".COM"]);
    if (systemGit) {
      return systemGit;
    }

    if (OsUtils.isWindows()) {
      return path.join(ExtraBin.gitDir, "cmd", "git.exe");
    }

    return "git";
  }

  static isGitPath(gitUrl: string): boolean {
    return GitUtils.parseGitPath(gitUrl) != null;
  }

  static parseGitPath(gitUrl: string): any {
    const result = gitUrl.match(GitUtils.GIT_REG_EXP)?.groups;
    if (!result) {
      return undefined;
    }

    let urlGroups: any = undefined;
    if (result.url) {
      urlGroups = result.url.match(GitUtils.GITHUB_REG_EXP)?.groups;
    }

    if (urlGroups) {
      for (const key in urlGroups) {
        result[key] = urlGroups[key];
      }
    }

    return result;
  }

  static localBaseDir(gitUrl: string): string {
    GitUtils.checkGitPath(gitUrl);

    const gitPath = GitUtils.parseGitPath(gitUrl);
    let gitBase = gitPath.url.replace(/\.git$/, "");
    if (gitPath.branch) {
      gitBase += "_" + gitPath.branch;
    }
    return gitBase.replace(/[\/\\:@ ]+/g, "_");
  }

  async clone(gitUrl: string, dst: string, shallow = false): Promise<void> {
    GitUtils.checkGitPath(gitUrl);

    const gitPath = GitUtils.parseGitPath(gitUrl);
    log.debug(`# GIT - CLONE - ${JSON.stringify(gitPath)} => ${dst}`);

    const timer = new Timer();
    this.feedback.start(`# GIT - CLONE - ${JSON.stringify(gitPath)} => ${dst}`);
    const tick = setInterval(() => this.feedback.show(), 300);

    const gitArgs = [
      this.gitCmd,
      "clone",
      "--progress",
      ...(OsUtils.isWindows() ? ["--config", "core.autocrlf=true"] : []),
      ...(gitPath.branch ? [`--branch=${gitPath.branch}`] : []),
      ...(shallow ? ["--single-branch", "--no-tags", "--depth", "1"] : []),
      "--",
      gitPath.url,
      dst,
    ];
    try {
      await OsUtils.runAndLog(gitArgs);
    } catch (err) {
      clearInterval(tick);
      throw err;
    }

    clearInterval(tick);
    this.feedback.reset(`# GIT - CLONE - ${JSON.stringify(gitPath)} => ${dst} (${timer.humanize()})`);
  }

  private async updateIfNeeded(workingDir: string, options: GitUpdateOptions = {}): Promise<boolean> {
    let remoteName: string;
    let branchName: string;
    let isDetached = false;

    try {
      const upstream = (
        await OsUtils.runAndLog(
          [this.gitCmd, "rev-parse", "--abbrev-ref", "@{u}"],
          workingDir,
        )
      ).trim();

      const slashIndex = upstream.indexOf("/");

      if (slashIndex < 0) {
        throw new NonRetryableGitError(t("lib.utils.git_utils.invalid_upstream", { workingDir, upstream }));
      }

      remoteName = upstream.substring(0, slashIndex);
      branchName = upstream.substring(slashIndex + 1);
    } catch {
      branchName = (
        await OsUtils.runAndLog(
          [this.gitCmd, "branch", "--show-current"],
          workingDir,
        )
      ).trim();

      if (!branchName && options.discardLocalChanges) {
        if (options.branch) {
          branchName = options.branch;
          isDetached = true;
        } else {
          try {
            const originHead = (
              await OsUtils.runAndLog(
                [this.gitCmd, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
                workingDir,
              )
            ).trim();
            const slashIndex = originHead.indexOf("/");
            if (slashIndex >= 0) {
              branchName = originHead.substring(slashIndex + 1);
              isDetached = true;
            }
          } catch {
            // No origin/HEAD symbolic ref available; fall through to NonRetryableGitError
          }
        }
      }

      if (!branchName) {
        throw new NonRetryableGitError(t("lib.utils.git_utils.no_current_branch", { workingDir }));
      }

      remoteName = "origin";

      log.debug(t("lib.utils.git_utils.no_upstream", { workingDir, remoteName, branchName }));
    }

    await OsUtils.runAndLog(
      [
        this.gitCmd,
        "fetch",
        "--quiet",
        "--no-tags",
        ...(options.shallow ? ["--depth", "1"] : []),
        remoteName,
        branchName,
      ],
      workingDir,
    );

    if (options.discardLocalChanges) {
      const shas = (
        await OsUtils.runAndLog(
          [this.gitCmd, "rev-parse", "HEAD", "FETCH_HEAD"],
          workingDir,
        )
      ).trim();
      const [headSha, fetchHeadSha] = shas.split(/\s+/);

      if (!isDetached && headSha && headSha === fetchHeadSha) {
        return false;
      }

      log.debug(t("lib.utils.git_utils.syncing", { workingDir, remoteName, branchName }));

      if (isDetached) {
        await OsUtils.runAndLog(
          [this.gitCmd, "checkout", "-B", branchName, "FETCH_HEAD"],
          workingDir,
        );
      } else {
        await OsUtils.runAndLog(
          [this.gitCmd, "reset", "--hard", "FETCH_HEAD"],
          workingDir,
        );
      }

      await OsUtils.runAndLog(
        [this.gitCmd, "clean", "-fd"],
        workingDir,
      );

      return true;
    }

    const counts = (
      await OsUtils.runAndLog(
        [this.gitCmd, "rev-list", "--left-right", "--count", "HEAD...FETCH_HEAD"],
        workingDir,
      )
    ).trim();
    const [aheadStr, behindStr] = counts.split(/\s+/);
    const ahead = Number(aheadStr);
    const behind = Number(behindStr);

    if (ahead === 0 && behind === 0) {
      return false;
    }

    if (ahead === 0 && behind > 0) {
      log.debug(t("lib.utils.git_utils.updating", { workingDir, branchName, behind }));

      // Fast-forward only. Never rewrite or merge.
      await OsUtils.runAndLog(
        [this.gitCmd, "merge", "--ff-only", "FETCH_HEAD"],
        workingDir,
      );

      return true;
    }

    if (behind === 0) {
      throw new NonRetryableGitError(t("lib.utils.git_utils.commits_diverged", { workingDir, remoteName, branchName }));
    }

    throw new NonRetryableGitError(t("lib.utils.git_utils.branched_diverged", { workingDir, remoteName, branchName }));
  }

  async update(workingDir: string, options: GitUpdateOptions = {}) {
    log.debug(`# GIT - UPDATE - ${workingDir}`);

    const timer = new Timer();
    this.feedback.start(`# GIT - UPDATE - ${workingDir}`);
    const tick = setInterval(() => this.feedback.show(), 300);
    
    let tries = 0;
    do {
      tries++;
      if (tries > 1) {
        log.debug(`# GIT - UPDATE - ${workingDir} - RETRY`);
      }

      try {
        const updated = await this.updateIfNeeded(workingDir, options);
        clearInterval(tick);
        if (updated) {
          log.debug(
            `# GIT - UPDATED - ${workingDir} (${timer.humanize()})`,
          );
          this.feedback.reset(
            `# GIT - UPDATED - ${workingDir} (${timer.humanize()})`,
          );
        } else {
          log.debug(
            `# GIT - UP TO DATE - ${workingDir} (${timer.humanize()})`,
          );
          this.feedback.reset(
            `# GIT - UP TO DATE - ${workingDir} (${timer.humanize()})`,
          );
        }

        return;
      } catch (error) {
        log.error(`git error - try ${tries} - ${error}`);
        if (error instanceof NonRetryableGitError) {
          tries = 3;
        }
      }
    } while (tries < 3);

    clearInterval(tick);
    throw Error(t("lib.utils.git_utils.unable_to_update", { workingDir }));
  }

  static checkGitPath(url: string) {
    if (!GitUtils.isGitPath(url)) {
      throw new Error(`Invalid git url - ${url}`);
    }
  }

  static gitRoot(startDir: string): string | undefined {
    let dir = startDir;

    do {
      const gitdir = path.resolve(dir, ".git");

      try {
        log.debug(`Looking for .git at ${gitdir}`);
        const fileInfo = Deno.lstatSync(gitdir);
        if (fileInfo.isDirectory) {
          log.debug(`Found .git at ${gitdir} - using ${dir}`);
          return dir;
        }
      } catch (err) {
        if (
          !(err instanceof Deno.errors.NotFound) &&
          !(err instanceof Deno.errors.PermissionDenied) &&
          !(err instanceof Deno.errors.NotCapable)
        ) {
          throw err;
        }
        log.debug(`Unable to check ${gitdir} - ${err}`);
      }

      const parentDir = path.dirname(dir);
      if (parentDir == dir) {
        return undefined;
      }

      dir = parentDir;
      log.debug(`Parent: ${dir}`);
    } while (dir.length > 0);

    return undefined;
  }
}


class NonRetryableGitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NonRetryableGitError";
  }
}
