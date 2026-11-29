import { assertEquals, assertRejects, fail } from "@std/assert";
import * as path from "@std/path";

import TestHelper from "../lib/test/test_helper.ts";
import { assertFolderIncludes } from "../lib/test/more_asserts.ts";
import FileCache from "../lib/fs/file_cache.ts";
import Extract from "./extract.ts";
import t from "../lib/i18n.ts";

Deno.test("ExtractAction should check if source exists", async () => {
  const src = TestHelper.fileThatDoesNotExist;
  const dst = TestHelper.folderThatDoesNotExist;
  const config = TestHelper.getConfig();
  const action = new Extract(config);
  const pkg = TestHelper.mockPackage();
  try {
    await action.execute(pkg, [src, dst]);
    fail("Expected ExtractAction.execute to throw for non-existent source");
  } catch (err) {
    const expectedMsg = t("lib.fs.file_utils.throwIfNotExistsError", { filePath: src });
    if (err instanceof Error) {
      assertEquals(err.message, expectedMsg);
    } else {
      fail("The exception should be an instance of Error indicating that file does not exist");
    }
  }
});

Deno.test({
  name: "ExtractAction should extract src to dst",
  fn: async () => {
    const src = TestHelper.validZipFile;
    const dst = TestHelper.getNewTempDir();
    const config = TestHelper.getConfig();
    config.configPaths.levainCacheDir = TestHelper.getNewTempDir();
    const action = new Extract(config);
    const pkg = TestHelper.mockPackage();

    await action.execute(pkg, [src, dst]);

    const expectedFiles = [
      path.join(dst, "test"),
      path.join(dst, "test", "abc.txt"),
      path.join(dst, "test", "hello.txt"),
    ];
    assertFolderIncludes(dst, expectedFiles);
  },
});

Deno.test({
  name: "ExtractAction should use cache",
  fn: async () => {
    const src = TestHelper.validZipFile;
    const dst = TestHelper.getNewTempDir();
    const config = TestHelper.getConfig();
    config.configPaths.levainCacheDir = TestHelper.getNewTempDir();
    const action = new Extract(config);
    const pkg = TestHelper.mockPackage();
    const cachedSrc = new FileCache(config).cachedFilePath(src);

    await action.execute(pkg, [src, dst]);

    assertFolderIncludes(config.configPaths.levainCacheDir, [cachedSrc]);
  },
});

Deno.test({
  name: "ExtractAction should extract src to dst with --type option",
  fn: async () => {
    const src = TestHelper.validZipFileWithoutExtension;
    const dst = TestHelper.getNewTempDir();
    const config = TestHelper.getConfig();
    config.configPaths.levainCacheDir = TestHelper.getNewTempDir();
    const action = new Extract(config);
    const pkg = TestHelper.mockPackage();

    await action.execute(pkg, ["--type", "zip", src, dst]);

    const expectedFiles = [
      path.join(dst, "test"),
      path.join(dst, "test", "abc.txt"),
      path.join(dst, "test", "hello.txt"),
    ];
    assertFolderIncludes(dst, expectedFiles);
  },
});

Deno.test("ExtractAction should reject missing arguments and unsupported --type values", async () => {
  const action = new Extract(TestHelper.getConfig());
  const pkg = TestHelper.mockPackage();

  await assertRejects(
    () => action.execute(pkg, ["only-source.zip"]),
    Error,
    "You must inform the file to extract and the destination directory",
  );
  await assertRejects(
    () => action.execute(pkg, ["--type", "rar", TestHelper.validZipFile, TestHelper.getNewTempDir()]),
    Error,
    "Unknown type 'rar'",
  );
});
