import { access, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import { x } from "tinyexec";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { tegami } from "../src";
import { createTegamiContext, resolveGraph } from "../src/context";
import {
  PackagePublishTask,
  collectPublishTasks,
  initPublishPlan,
  runPreflights,
  runPublishPlan,
  type PackagePublishResult,
  type PublishPlan,
} from "../src/plans/publish";
import { writePublishLock } from "./helpers/lock";
import {
  fetchMock,
  installRegistryFetchMock,
  mockRegistryMissing,
  mockRegistryPublished,
  npmPackumentUrl,
  fetchedRequests,
  PACKUMENT_ACCEPT,
  uninstallRegistryFetchMock,
} from "./helpers/registry-fetch";

vi.mock("tinyexec", () => ({
  x: vi.fn(),
}));

const tempDirs: string[] = [];
const exec = vi.mocked(x);

beforeEach(() => {
  exec.mockReset();
  installRegistryFetchMock();
  mockRegistryMissing();
  mockPendingPlan();
});

afterEach(async () => {
  uninstallRegistryFetchMock();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { force: true, recursive: true })));
});

describe("publish plans", () => {
  test("skips registry and publish commands for dry runs", async () => {
    const { cwd, lockPath } = await createPublishFixture({
      registry: "https://registry.example.test",
    });

    const context = await createResolvedContext({ cwd, lockPath: lockPath });
    const plan = await publishFixture(context, { dryRun: true });
    const result = plan.packages.get("npm:@acme/core");

    expect(result?.publishResult).toEqual({ type: "published" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
  });

  test("skips publish when the plan is already finished", async () => {
    const { cwd, lockPath } = await createPublishFixture({
      registry: "https://registry.example.test",
    });

    mockRegistryPublished();

    await expect(
      tegami({
        cwd,
        lockPath: lockPath,
        npm: { client: "pnpm" },
      }).publish({ dryRun: false }),
    ).resolves.toBe("skipped");

    expect(fetchedRequests()).toContainEqual({
      url: npmPackumentUrl("https://registry.example.test", "@acme/core"),
      headers: { accept: PACKUMENT_ACCEPT },
    });
    expect(exec).not.toHaveBeenCalled();
  });

  test("derives package changelogs from top-level plan changelogs", async () => {
    const { cwd, lockPath } = await createPublishFixture();
    await writePublishLock(cwd, {
      path: lockPath,
      changelogs: [
        {
          filename: "change.md",
          content: `---
packages:
  "@acme/core": minor
---

## Add proxy server

Some description.
`,
        },
      ],
      packages: [{ id: "npm:@acme/core", updated: true, changelogIds: ["change.md"] }],
      npm: [{ id: "npm:@acme/core", distTag: "latest" }],
    });

    const context = await createResolvedContext({ cwd, lockPath: lockPath });
    const plan = await publishFixture(context, { dryRun: true });
    const changelogs = plan.packages.get("npm:@acme/core")?.changelogs ?? [];

    expect(changelogs.map(normalizeChangelog)).toMatchInlineSnapshot(`
      [
        {
          "filename": "change.md",
          "id": "change.md",
          "packages": {
            "@acme/core": {
              "type": "minor",
            },
          },
          "sections": [
            {
              "content": "Some description.",
              "depth": 2,
              "title": "Add proxy server",
            },
          ],
        },
      ]
    `);
  });

  test("captures package publish failures in the task state", async () => {
    const { cwd, lockPath } = await createMultiPackagePublishFixture();

    exec.mockImplementation((_command, args = [], options = {}) => {
      if (args.at(0) === "publish") {
        const cwd = options.nodeOptions?.cwd;
        if (typeof cwd === "string" && normalizeDirPath(cwd).endsWith("packages/ui")) {
          return commandResult({ exitCode: 1, stderr: "publish failed" });
        }

        return commandResult();
      }

      throw new Error(`Unexpected command: ${args.join(" ")}`);
    });

    const context = await createResolvedContext({ cwd, lockPath: lockPath });
    const plan = await initPublishPlan(context, {});
    if (!plan) throw new Error("missing plan");
    await runPreflights(context, plan);

    await expect(runPublishPlan(context, plan)).rejects.toThrow(
      'Failed to publish @acme/ui@1.0.1 with dist-tag "latest".',
    );

    const task = plan.tasks.find(
      (task) => task instanceof PackagePublishTask && task.pkg.id === "npm:@acme/ui",
    );
    const ui = plan.packages.get("npm:@acme/ui");

    expect(task?.getResult()).toMatchObject({
      status: "failed",
      error: {
        message: expect.stringContaining(
          'Failed to publish @acme/ui@1.0.1 with dist-tag "latest".',
        ),
      },
    });
    expect(ui?.publishResult).toMatchObject({
      type: "failed",
    });
    expect(exec.mock.calls.every(([, args]) => args?.at(0) !== "tag")).toBe(true);
  });

  test("runs afterPublish hooks for failed publishes, exposing the outcome", async () => {
    const { cwd, lockPath } = await createMultiPackagePublishFixture();

    exec.mockImplementation((_command, args = [], options = {}) => {
      if (args.at(0) === "publish") {
        const cwd = options.nodeOptions?.cwd;
        if (typeof cwd === "string" && normalizeDirPath(cwd).endsWith("packages/ui")) {
          return commandResult({ exitCode: 1, stderr: "publish failed" });
        }

        return commandResult();
      }

      throw new Error(`Unexpected command: ${args.join(" ")}`);
    });

    const observed = new Map<string, PackagePublishResult | undefined>();
    const context = await createResolvedContext({ cwd, lockPath });
    context.plugins = [
      ...context.plugins,
      {
        name: "observer",
        afterPublish({ pkg, plan }) {
          observed.set(pkg.id, plan.packages.get(pkg.id)?.publishResult);
        },
      },
    ];

    const plan = await initPublishPlan(context, {});
    if (!plan) throw new Error("missing plan");
    await runPreflights(context, plan);

    await expect(runPublishPlan(context, plan)).rejects.toThrow("Failed to publish @acme/ui@1.0.1");

    expect(observed.get("npm:@acme/core")).toEqual({ type: "published" });
    expect(observed.get("npm:@acme/ui")).toMatchObject({ type: "failed" });
  });

  test("rejects multiple package publish tasks for the same package", async () => {
    const { cwd, lockPath } = await createPublishFixture();
    const context = await createResolvedContext({ cwd, lockPath });
    const plan = await initPublishPlan(context, {});
    if (!plan) throw new Error("missing plan");
    await runPreflights(context, plan);

    const npmPlugin = context.plugins.find((plugin) => plugin.name === "npm")!;
    const duplicatePlugin = {
      name: "duplicate",
      publishTasks({ plan }: { plan: PublishPlan }) {
        return plan.getPackagesToPublish().map(
          (pkg) =>
            new (class extends PackagePublishTask {
              publish() {
                return { type: "published" as const };
              }
            })(pkg),
        );
      },
    };

    await expect(
      collectPublishTasks({ ...context, plugins: [npmPlugin, duplicatePlugin] }, plan),
    ).rejects.toThrow(/Package "npm:@acme\/core" has multiple publish tasks/);
  });

  test("rejects package tasks for packages not selected for publishing", async () => {
    const { cwd, lockPath } = await createPublishFixture();
    const context = await createResolvedContext({ cwd, lockPath });
    const plan = await initPublishPlan(context, {});
    if (!plan) throw new Error("missing plan");
    await runPreflights(context, plan);

    const pkg = context.graph.get("npm:@acme/core")!;
    plan.packages.get(pkg.id)!.preflight!.shouldPublish = false;
    const invalidPlugin = {
      name: "invalid",
      publishTasks() {
        return new (class extends PackagePublishTask {
          publish() {
            return { type: "published" as const };
          }
        })(pkg);
      },
    };

    await expect(
      collectPublishTasks({ ...context, plugins: [invalidPlugin] }, plan),
    ).rejects.toThrow(/not selected for publishing/);
  });

  test("publishes versions that are missing from the registry", async () => {
    const { cwd, packagePath, lockPath } = await createPublishFixture();

    exec.mockImplementation((_command, args = []) => {
      if (args.at(0) === "publish") {
        return commandResult();
      }

      throw new Error(`Unexpected command: ${args.join(" ")}`);
    });

    const context = await createResolvedContext({ cwd, lockPath: lockPath });
    const plan = await publishFixture(context, { dryRun: false });
    const result = plan.packages.get("npm:@acme/core");

    expect(result?.publishResult).toEqual({ type: "published" });
    expect(fetchedRequests()).toContainEqual({
      url: npmPackumentUrl(undefined, "@acme/core"),
      headers: { accept: PACKUMENT_ACCEPT },
    });
    expect(exec.mock.calls[0]?.[0]).toBe("pnpm");
    expect(exec.mock.calls[0]?.[1]).toEqual(["publish", "--tag", "latest", "--no-git-checks"]);
    expect(normalizeDirPath(String(exec.mock.calls[0]?.[2]?.nodeOptions?.cwd))).toBe(
      normalizeDirPath(packagePath),
    );
    expect(exec.mock.calls[0]?.[2]?.nodeOptions?.stdio).toBeUndefined();
  });

  test("inherits terminal stdio for interactive publishing", async () => {
    const { cwd, packagePath, lockPath } = await createPublishFixture();

    exec.mockImplementation((_command, args = []) => {
      if (args.at(0) === "publish") return commandResult();

      throw new Error(`Unexpected command: ${args.join(" ")}`);
    });

    await withTerminal({ isTTY: true }, async () => {
      const context = await createResolvedContext({ cwd, lockPath: lockPath });
      const plan = await publishFixture(context, { dryRun: false });

      expect(plan.packages.get("npm:@acme/core")?.publishResult).toEqual({ type: "published" });
    });

    expect(exec).toHaveBeenCalledTimes(1);
    expect(exec.mock.calls[0]).toEqual([
      "pnpm",
      ["publish", "--tag", "latest", "--no-git-checks"],
      { nodeOptions: { cwd: packagePath, stdio: "inherit" } },
    ]);
  });

  test("inherits terminal stdio for npm publishing through the Bun client", async () => {
    const { cwd, packagePath, lockPath } = await createPublishFixture();

    exec.mockImplementation((command, args = []) => {
      if (command === "bun" && args.at(0) === "pm") return commandResult();
      if (command === "npm" && args.at(0) === "publish") return commandResult();
      throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
    });

    await withTerminal({ isTTY: true }, async () => {
      const context = await createResolvedContext({
        cwd,
        lockPath: lockPath,
        npm: { client: "bun" },
      });
      const plan = await publishFixture(context, { dryRun: false });

      expect(plan.packages.get("npm:@acme/core")?.publishResult).toEqual({ type: "published" });
    });

    const packCall = exec.mock.calls.find(
      ([command, args]) => command === "bun" && args?.at(0) === "pm",
    );
    expect(packCall?.[2]?.nodeOptions?.stdio).toBeUndefined();

    const publishCall = exec.mock.calls.find(
      ([command, args]) => command === "npm" && args?.at(0) === "publish",
    );
    expect(publishCall?.[2]?.nodeOptions).toEqual({ cwd: packagePath, stdio: "inherit" });
  });

  test("keeps registry output captured in CI even when stdin is a TTY", async () => {
    const { cwd, packagePath, lockPath } = await createPublishFixture();

    exec.mockImplementation((_command, args = []) => {
      if (args.at(0) === "publish") return commandResult();
      throw new Error(`Unexpected command: ${args.join(" ")}`);
    });

    await withTerminal({ isTTY: true, ci: true }, async () => {
      const context = await createResolvedContext({ cwd, lockPath: lockPath });
      const plan = await publishFixture(context, { dryRun: false });

      expect(plan.packages.get("npm:@acme/core")?.publishResult).toEqual({ type: "published" });
    });

    expect(exec.mock.calls[0]?.[2]?.nodeOptions).toEqual({ cwd: packagePath });
  });

  test("still publishes when only replay changelog files remain", async () => {
    const { cwd, lockPath } = await createPublishFixture();

    await writeFile(
      join(cwd, ".tegami/replay.md"),
      `---
packages:
  "@acme/core":
    replay: ["@acme/core@2.0.0"]
---

## Replay notes

Included again on 2.0.0.
`,
    );

    exec.mockImplementation((_command, args = []) => {
      if (args.at(0) === "publish") {
        return commandResult();
      }

      throw new Error(`Unexpected command: ${args.join(" ")}`);
    });

    const result = await tegami({ cwd, lockPath: lockPath }).publish();
    expect(result).not.toBe("skipped");
  });

  test("skips publish when no publish plan exists", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "tegami-publish-"));
    tempDirs.push(cwd);

    await expect(tegami({ cwd }).publish()).resolves.toBe("skipped");
  });

  test("skips publish when the plan has no publishable packages", async () => {
    const { cwd, lockPath } = await createPublishFixture();

    await writePublishLock(cwd, {
      path: lockPath,
      packages: [{ id: "npm:@acme/core", updated: false }],
      npm: [{ id: "npm:@acme/core", distTag: "latest" }],
    });

    await expect(
      tegami({
        cwd,
        lockPath: lockPath,
      }).publish(),
    ).resolves.toBe("skipped");
  });

  test("partial publish only publishes selected packages", async () => {
    const { cwd, lockPath } = await createMultiPackagePublishFixture();

    exec.mockImplementation((_command, args = []) => {
      if (args.at(0) === "publish") {
        return commandResult();
      }

      throw new Error(`Unexpected command: ${args.join(" ")}`);
    });

    const context = await createResolvedContext({ cwd, lockPath: lockPath });
    const plan = await publishFixture(context, { dryRun: false, packages: ["@acme/core"] });

    expect(plan.packages.get("npm:@acme/core")?.publishResult).toEqual({ type: "published" });
    expect(plan.packages.get("npm:@acme/ui")?.preflight?.shouldPublish).toBe(false);
    expect(plan.packages.get("npm:@acme/ui")?.publishResult).toEqual({ type: "skipped" });
    expect(exec.mock.calls).toHaveLength(1);
  });

  test("partial publish includes wait dependencies from preflight", async () => {
    const { cwd, lockPath } = await createMultiPackagePublishFixture();

    exec.mockImplementation((_command, args = []) => {
      if (args.at(0) === "publish") {
        return commandResult();
      }

      throw new Error(`Unexpected command: ${args.join(" ")}`);
    });

    const context = await createResolvedContext({ cwd, lockPath: lockPath });
    withPreflightWait(context, {
      "npm:@acme/ui": { wait: ["npm:@acme/core"] },
    });
    const plan = await publishFixture(context, { dryRun: false, packages: ["npm:@acme/ui"] });

    expect(plan.packages.get("npm:@acme/core")?.preflight?.shouldPublish).toBe(true);
    expect(plan.packages.get("npm:@acme/core")?.publishResult).toEqual({ type: "published" });
    expect(plan.packages.get("npm:@acme/ui")?.publishResult).toEqual({ type: "published" });
    expect(exec.mock.calls).toHaveLength(2);
  });

  test("partial publish includes optionalWait dependencies from preflight", async () => {
    const { cwd, lockPath } = await createMultiPackagePublishFixture();

    exec.mockImplementation((_command, args = []) => {
      if (args.at(0) === "publish") {
        return commandResult();
      }

      throw new Error(`Unexpected command: ${args.join(" ")}`);
    });

    const context = await createResolvedContext({ cwd, lockPath: lockPath });
    const plan = await publishFixture(context, { dryRun: false, packages: ["npm:@acme/ui"] });

    expect(plan.packages.get("npm:@acme/core")?.preflight?.shouldPublish).toBe(true);
    expect(plan.packages.get("npm:@acme/core")?.publishResult).toEqual({ type: "published" });
    expect(plan.packages.get("npm:@acme/ui")?.publishResult).toEqual({ type: "published" });
    expect(exec.mock.calls).toHaveLength(2);
  });

  test("partial publish includes transitive wait dependencies", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "tegami-publish-"));
    const basePath = join(cwd, "packages/base");
    const corePath = join(cwd, "packages/core");
    const uiPath = join(cwd, "packages/ui");
    const lockPath = join(cwd, ".tegami/publish-lock.yaml");
    tempDirs.push(cwd);

    await mkdir(basePath, { recursive: true });
    await mkdir(corePath, { recursive: true });
    await mkdir(uiPath, { recursive: true });
    await writeFile(join(cwd, "pnpm-workspace.yaml"), `packages:\n  - "packages/*"\n`);
    await writeJson(join(basePath, "package.json"), { name: "@acme/base", version: "1.0.1" });
    await writeJson(join(corePath, "package.json"), { name: "@acme/core", version: "1.0.1" });
    await writeJson(join(uiPath, "package.json"), { name: "@acme/ui", version: "1.0.1" });
    await writePublishLock(cwd, {
      path: lockPath,
      packages: [
        { id: "npm:@acme/base", updated: true },
        { id: "npm:@acme/core", updated: true },
        { id: "npm:@acme/ui", updated: true },
      ],
      npm: [
        { id: "npm:@acme/base", distTag: "latest" },
        { id: "npm:@acme/core", distTag: "latest" },
        { id: "npm:@acme/ui", distTag: "latest" },
      ],
    });

    exec.mockImplementation((_command, args = []) => {
      if (args.at(0) === "publish") {
        return commandResult();
      }

      throw new Error(`Unexpected command: ${args.join(" ")}`);
    });

    const context = await createResolvedContext({ cwd, lockPath });
    withPreflightWait(context, {
      "npm:@acme/ui": { wait: ["npm:@acme/core"] },
      "npm:@acme/core": { wait: ["npm:@acme/base"] },
    });
    const plan = await publishFixture(context, { dryRun: false, packages: ["npm:@acme/ui"] });

    expect(plan.packages.get("npm:@acme/base")?.preflight?.shouldPublish).toBe(true);
    expect(plan.packages.get("npm:@acme/core")?.preflight?.shouldPublish).toBe(true);
    expect(plan.packages.get("npm:@acme/base")?.publishResult).toEqual({ type: "published" });
    expect(plan.packages.get("npm:@acme/core")?.publishResult).toEqual({ type: "published" });
    expect(plan.packages.get("npm:@acme/ui")?.publishResult).toEqual({ type: "published" });
    expect(exec.mock.calls).toHaveLength(3);
  });

  test("partial publish resolves group references", async () => {
    const { cwd, lockPath } = await createMultiPackagePublishFixture();

    exec.mockImplementation((_command, args = []) => {
      if (args.at(0) === "publish") {
        return commandResult();
      }

      throw new Error(`Unexpected command: ${args.join(" ")}`);
    });

    const context = await createResolvedContext({
      cwd,
      lockPath,
      groups: { acme: {} },
      packages: {
        "@acme/core": { group: "acme" },
        "@acme/ui": { group: "acme" },
      },
    });
    const plan = await publishFixture(context, { dryRun: false, packages: ["group:acme"] });

    expect(plan.packages.get("npm:@acme/core")?.publishResult).toEqual({ type: "published" });
    expect(plan.packages.get("npm:@acme/ui")?.publishResult).toEqual({ type: "published" });
    expect(exec.mock.calls).toHaveLength(2);
  });

  test("partial publish skips when package references match nothing", async () => {
    const { cwd, lockPath } = await createPublishFixture();

    await expect(
      tegami({ cwd, lockPath: lockPath }).publish({ packages: ["@acme/missing"] }),
    ).resolves.toBe("skipped");
  });
});

describe("npm publish conflicts", () => {
  const stagedConflict = JSON.stringify({
    success: false,
    error: 'Cannot publish over previously staged version "1.0.1".',
  });

  test("skips when a staged 409 becomes visible on registry re-check without marking latest", async () => {
    const { cwd, lockPath } = await createPublishFixture();
    await writePublishLock(cwd, {
      path: lockPath,
      packages: [{ id: "npm:@acme/core", updated: true }],
      npm: [{ id: "npm:@acme/core", distTag: "latest" }],
      markLatest: ["npm:@acme/core"],
    });

    fetchMock
      .mockResolvedValueOnce(new Response("Not found", { status: 404 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ versions: { "1.0.1": {} } }), { status: 200 }),
      );

    exec.mockResolvedValue(
      execResult({
        exitCode: 1,
        stderr: `ERR_PNPM_FAILED_TO_PUBLISH: Failed to publish package @acme/core@1.0.1 (status 409 Conflict): ${stagedConflict}`,
      }),
    );

    const context = await createResolvedContext({ cwd, lockPath });
    const plan = await publishFixture(context, { dryRun: false });

    expect(plan.packages.get("npm:@acme/core")?.publishResult).toEqual({ type: "skipped" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(exec.mock.calls.every(([, args]) => args?.at(0) !== "dist-tag")).toBe(true);
  });

  test("skips when a previously published conflict is confirmed on registry re-check", async () => {
    const { cwd, lockPath } = await createPublishFixture();

    fetchMock
      .mockResolvedValueOnce(new Response("Not found", { status: 404 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ versions: { "1.0.1": {} } }), { status: 200 }),
      );

    exec.mockResolvedValue(
      execResult({
        exitCode: 1,
        stderr:
          "npm error code E403\nnpm error 403 You cannot publish over the previously published versions: 1.0.1.",
      }),
    );

    const context = await createResolvedContext({ cwd, lockPath });
    const plan = await publishFixture(context, { dryRun: false });

    expect(plan.packages.get("npm:@acme/core")?.publishResult).toEqual({ type: "skipped" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("fails with staged hint when a 409 version is still not visible on re-check", async () => {
    const { cwd, lockPath } = await createPublishFixture();

    fetchMock
      .mockResolvedValueOnce(new Response("Not found", { status: 404 }))
      .mockResolvedValueOnce(new Response("Not found", { status: 404 }));

    exec.mockResolvedValue(
      execResult({
        exitCode: 1,
        stderr: `Failed to publish package @acme/core@1.0.1 (status 409 Conflict): ${stagedConflict}`,
      }),
    );

    const context = await createResolvedContext({ cwd, lockPath });
    const plan = await initPublishPlan(context, {});
    if (!plan) throw new Error("missing plan");
    await runPreflights(context, plan);

    await expect(runPublishPlan(context, plan)).rejects.toThrow(
      /Failed to publish @acme\/core@1\.0\.1 with dist-tag "latest"\. This version is staged on the registry but not visible yet/,
    );

    expect(plan.packages.get("npm:@acme/core")?.publishResult).toMatchObject({
      type: "failed",
      error: expect.stringContaining(
        'Failed to publish @acme/core@1.0.1 with dist-tag "latest". This version is staged on the registry but not visible yet',
      ),
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("handles staged 409 identically through the bun client", async () => {
    const { cwd, lockPath } = await createPublishFixture();

    fetchMock
      .mockResolvedValueOnce(new Response("Not found", { status: 404 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ versions: { "1.0.1": {} } }), { status: 200 }),
      );

    exec.mockImplementation((command, args = []) => {
      if (command === "bun" && args.at(0) === "pm") return commandResult();
      if (command === "npm" && args.at(0) === "publish") {
        return commandResult({
          exitCode: 1,
          stderr: `npm error 409 Conflict: ${stagedConflict}`,
        });
      }
      throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
    });

    const context = await createResolvedContext({ cwd, lockPath, npm: { client: "bun" } });
    const skippedPlan = await publishFixture(context, { dryRun: false });
    expect(skippedPlan.packages.get("npm:@acme/core")?.publishResult).toEqual({ type: "skipped" });

    fetchMock
      .mockResolvedValueOnce(new Response("Not found", { status: 404 }))
      .mockResolvedValueOnce(new Response("Not found", { status: 404 }));

    await expect(publishFixture(context, { dryRun: false })).rejects.toThrow(
      /Failed to publish @acme\/core@1\.0\.1 with dist-tag "latest"\. This version is staged on the registry but not visible yet/,
    );
  });

  test("does not re-check the registry on non-conflict publish failures", async () => {
    const { cwd, lockPath } = await createPublishFixture();

    exec.mockResolvedValue(execResult({ exitCode: 1, stderr: "publish failed" }));

    const context = await createResolvedContext({ cwd, lockPath });

    await expect(publishFixture(context, { dryRun: false })).rejects.toThrow(
      'Failed to publish @acme/core@1.0.1 with dist-tag "latest".\n(exit 1)\npublish failed',
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("npm aliases", () => {
  const alias = { packages: { "@acme/core": { npm: { alias: ["acme-core"] } } } };

  /** the primary name is on the registry, the alias is not */
  function mockAliasMissing() {
    fetchMock.mockImplementation(async (url) =>
      String(url).endsWith("/acme-core")
        ? new Response("Not found", { status: 404 })
        : new Response(JSON.stringify({ versions: { "1.0.1": {} } }), { status: 200 }),
    );
  }

  /** records the manifest name each publish command sees, in call order */
  function mockPublish(failing?: string): string[] {
    const names: string[] = [];
    exec.mockImplementation((async (
      _command: string,
      args: string[] = [],
      options: { nodeOptions?: { cwd?: string } } = {},
    ) => {
      if (args.at(0) === "dist-tag") return execResult();
      if (args.at(0) !== "publish") throw new Error(`Unexpected command: ${args.join(" ")}`);

      const cwd = String(options.nodeOptions?.cwd);
      const manifest = JSON.parse(await readFile(join(cwd, "package.json"), "utf8"));
      names.push(manifest.name);
      if (manifest.name === failing) return execResult({ exitCode: 1, stderr: "publish failed" });
      return execResult();
    }) as unknown as typeof x);
    return names;
  }

  async function manifestName(packagePath: string): Promise<string> {
    return JSON.parse(await readFile(join(packagePath, "package.json"), "utf8")).name;
  }

  test("publishes every name from the package directory, restoring the manifest", async () => {
    const { cwd, packagePath, lockPath } = await createPublishFixture();
    await writePublishLock(cwd, {
      path: lockPath,
      packages: [{ id: "npm:@acme/core", updated: true }],
      npm: [{ id: "npm:@acme/core", distTag: "latest" }],
      markLatest: ["npm:@acme/core"],
    });
    const names = mockPublish();

    const context = await createResolvedContext({ cwd, lockPath, ...alias });
    const plan = await publishFixture(context, { dryRun: false });

    expect(plan.packages.get("npm:@acme/core")?.publishResult).toEqual({ type: "published" });
    expect(names).toEqual(["@acme/core", "acme-core"]);
    await expect(manifestName(packagePath)).resolves.toBe("@acme/core");
    expect(fetchedRequests().map((request) => request.url)).toEqual([
      npmPackumentUrl(undefined, "@acme/core"),
      npmPackumentUrl(undefined, "acme-core"),
    ]);
    expect(exec).toHaveBeenCalledWith(
      "npm",
      ["dist-tag", "add", "acme-core@1.0.1", "latest", "--registry", "https://registry.npmjs.org"],
      { nodeOptions: { cwd: packagePath } },
    );
  });

  test("only publishes the names missing from the registry", async () => {
    const { cwd, lockPath } = await createPublishFixture();
    mockAliasMissing();
    const names = mockPublish();

    const context = await createResolvedContext({ cwd, lockPath, ...alias });
    const plan = await publishFixture(context, { dryRun: false });

    expect(plan.packages.get("npm:@acme/core")?.publishResult).toEqual({ type: "published" });
    expect(names).toEqual(["acme-core"]);
  });

  test("restores the manifest when an alias publish fails", async () => {
    const { cwd, packagePath, lockPath } = await createPublishFixture();
    const names = mockPublish("acme-core");

    const context = await createResolvedContext({ cwd, lockPath, ...alias });
    await expect(publishFixture(context, { dryRun: false })).rejects.toThrow(
      'Failed to publish acme-core@1.0.1 with dist-tag "latest".',
    );

    expect(names).toEqual(["@acme/core", "acme-core"]);
    await expect(manifestName(packagePath)).resolves.toBe("@acme/core");
  });

  test("keeps the publish lock until every name is published", async () => {
    const { cwd, lockPath } = await createPublishFixture();
    mockAliasMissing();

    await expect(tegami({ cwd, lockPath, ...alias }).cleanup()).resolves.toEqual({
      state: "skipped",
      reason: "pending",
    });
  });
});

describe("cleanup publish plan", () => {
  test("removes the publish plan when publishing has finished", async () => {
    const { cwd, lockPath } = await createPublishFixture({
      registry: "https://registry.example.test",
    });

    mockRegistryPublished();

    await expect(
      tegami({ cwd, lockPath: lockPath, npm: { client: "npm" } }).cleanup(),
    ).resolves.toEqual({
      state: "removed",
    });
    await expect(access(lockPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("skips cleanup when the publish plan is still pending", async () => {
    const { cwd, lockPath } = await createPublishFixture();

    await expect(tegami({ cwd, lockPath: lockPath }).cleanup()).resolves.toEqual({
      state: "skipped",
      reason: "pending",
    });
    await expect(readFile(lockPath, "utf8")).resolves.toBeTruthy();
  });

  test("skips cleanup when no publish plan exists", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "tegami-publish-cleanup-"));
    tempDirs.push(cwd);
    const lockPath = join(cwd, ".tegami/publish-lock.yaml");

    await expect(tegami({ cwd, lockPath: lockPath }).cleanup()).resolves.toEqual({
      state: "skipped",
      reason: "no-plan",
    });
  });

  test("tegami.cleanup removes a finished publish plan", async () => {
    const { cwd, lockPath } = await createPublishFixture({
      registry: "https://registry.example.test",
    });

    mockRegistryPublished();

    await expect(
      tegami({ cwd, lockPath: lockPath, npm: { client: "npm" } }).cleanup(),
    ).resolves.toEqual({
      state: "removed",
    });
  });
});

async function createPublishFixture(options: { registry?: string } = {}): Promise<{
  cwd: string;
  packagePath: string;
  lockPath: string;
}> {
  const cwd = await mkdtemp(join(tmpdir(), "tegami-publish-"));
  const packagePath = join(cwd, "packages/core");
  const lockPath = join(cwd, ".tegami/publish-lock.yaml");
  tempDirs.push(cwd);

  await mkdir(packagePath, { recursive: true });
  await writeJson(join(cwd, "package.json"), {
    name: "fixture",
    private: true,
    workspaces: ["packages/*"],
  });
  await writeFile(join(cwd, "pnpm-workspace.yaml"), `packages:\n  - "packages/*"\n`);
  await writeJson(join(packagePath, "package.json"), {
    name: "@acme/core",
    version: "1.0.1",
    ...(options.registry
      ? {
          publishConfig: {
            registry: options.registry,
          },
        }
      : {}),
  });
  await writePublishLock(cwd, {
    path: lockPath,
    packages: [{ id: "npm:@acme/core", updated: true }],
    npm: [{ id: "npm:@acme/core", distTag: "latest" }],
  });

  return {
    cwd,
    packagePath,
    lockPath,
  };
}

async function createMultiPackagePublishFixture(): Promise<{
  cwd: string;
  corePath: string;
  uiPath: string;
  lockPath: string;
}> {
  const cwd = await mkdtemp(join(tmpdir(), "tegami-publish-"));
  const corePath = join(cwd, "packages/core");
  const uiPath = join(cwd, "packages/ui");
  const lockPath = join(cwd, ".tegami/publish-lock.yaml");
  tempDirs.push(cwd);

  await mkdir(corePath, { recursive: true });
  await mkdir(uiPath, { recursive: true });
  await writeFile(join(cwd, "pnpm-workspace.yaml"), `packages:\n  - "packages/*"\n`);
  await writeJson(join(corePath, "package.json"), {
    name: "@acme/core",
    version: "1.0.1",
  });
  await writeJson(join(uiPath, "package.json"), {
    name: "@acme/ui",
    version: "1.0.1",
    dependencies: {
      "@acme/core": "workspace:*",
    },
  });
  await writePublishLock(cwd, {
    path: lockPath,
    packages: [
      { id: "npm:@acme/core", updated: true },
      { id: "npm:@acme/ui", updated: true },
    ],
    npm: [
      { id: "npm:@acme/core", distTag: "latest" },
      { id: "npm:@acme/ui", distTag: "latest" },
    ],
  });

  return {
    cwd,
    corePath,
    uiPath,
    lockPath,
  };
}

async function publishFixture(
  context: Awaited<ReturnType<typeof createTegamiContext>>,
  options: { dryRun?: boolean; packages?: string[] } = {},
) {
  const plan = await initPublishPlan(context, options);
  if (!plan) throw new Error("missing plan");
  await runPreflights(context, plan);
  await runPublishPlan(context, plan);
  return plan;
}

async function createResolvedContext(options: Parameters<typeof createTegamiContext>[0]) {
  const context = await createTegamiContext({
    npm: { client: "pnpm" },
    ...options,
  });
  await resolveGraph(context);
  return context;
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

type ExecResult = Awaited<ReturnType<typeof x>>;

function execResult(overrides: Partial<ExecResult> = {}): ExecResult {
  return {
    exitCode: 0,
    stdout: "",
    stderr: "",
    ...overrides,
  } as ExecResult;
}

function commandResult(overrides: Partial<ExecResult> = {}): ReturnType<typeof x> {
  return execResult(overrides) as unknown as ReturnType<typeof x>;
}

function mockPendingPlan() {
  exec.mockResolvedValue(
    execResult({
      exitCode: 1,
      stderr: "npm ERR! code E404\nnpm ERR! 404 Not Found",
    }),
  );
}

function normalizeChangelog(changelog: {
  id: string;
  filename: string;
  subject?: string;
  packages: Map<string, { type?: string; replay?: string[] }>;
  sections: Array<{ title: string; content: string; depth: number }>;
}) {
  return {
    id: changelog.id,
    filename: changelog.filename,
    ...(changelog.subject ? { subject: changelog.subject } : {}),
    packages: Object.fromEntries(
      [...changelog.packages.entries()].map(([key, config]) => {
        const value: Record<string, unknown> = {};
        if (config.type) value.type = config.type;
        if (config.replay?.length) value.replay = config.replay;
        return [key, value];
      }),
    ),
    sections: changelog.sections,
  };
}

function normalizeDirPath(path: string): string {
  const normalized = normalize(path);
  return normalized.length > 1 ? normalized.replace(/[\\/]+$/, "") : normalized;
}

async function withTerminal<T>(
  options: { isTTY: boolean; ci?: boolean },
  run: () => Promise<T>,
): Promise<T> {
  const stdinIsTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
  const previousCI = process.env.CI;

  Object.defineProperty(process.stdin, "isTTY", {
    configurable: true,
    value: options.isTTY,
  });

  if (options.ci) process.env.CI = "true";
  else delete process.env.CI;

  try {
    return await run();
  } finally {
    if (stdinIsTTY) Object.defineProperty(process.stdin, "isTTY", stdinIsTTY);
    else Reflect.deleteProperty(process.stdin, "isTTY");

    if (previousCI === undefined) delete process.env.CI;
    else process.env.CI = previousCI;
  }
}

function withPreflightWait(
  context: Awaited<ReturnType<typeof createTegamiContext>>,
  waits: Record<string, { wait?: string[]; optionalWait?: string[] }>,
) {
  const npmPlugin = context.plugins.find((plugin) => plugin.name === "npm");
  if (!npmPlugin?.publishPreflight) {
    throw new Error("npm publishPreflight hook is missing");
  }

  const original = npmPlugin.publishPreflight;
  npmPlugin.publishPreflight = async function (opts) {
    const preflight = await original.call(this, opts);
    const extra = waits[opts.pkg.id];
    if (!preflight || !extra) return preflight;

    return {
      ...preflight,
      ...extra,
    };
  };
}
