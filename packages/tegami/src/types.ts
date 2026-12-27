import type { TegamiContext } from "./context";
import type { Draft, PackageDraft } from "./plans/draft";
import type { NpmPluginOptions } from "./providers/npm";
import type { WorkspacePackage } from "./graph";
import type { PackagePublishResult, PublishPlan, PublishTask } from "./plans/publish";
import type { PublishLock } from "./plans/lock";
import type { TegamiCliRegistry } from "./cli/core";

/** Generates changelog content for a package release. */
export interface LogGenerator {
  generate(
    this: TegamiContext,
    opts: {
      pkg: WorkspacePackage;
      packageDraft: PackageDraft;
      draft: Draft;
    },
  ): string | Promise<string>;
}

export interface TegamiOptions<Groups extends string = string> {
  /** Workspace root. Defaults to the current working directory. */
  cwd?: string;
  /** Directory containing pending changelog markdown files. */
  changelogDir?: string;
  /** Path to the publish lock file. Defaults to `.tegami/publish-lock.yaml`. */
  lockPath?: string;
  /** Changelog generator used when applying a draft. */
  generator?: LogGenerator;
  /** Per-package options keyed by package name or a function. */
  packages?:
    | Record<string, PackageOptions<NoInfer<Groups>>>
    | ((pkg: WorkspacePackage) => PackageOptions<NoInfer<Groups>> | undefined);
  plugins?: TegamiPluginOption[];

  groups?: Record<Groups, GroupOptions>;

  /** Package names, ids, or regex patterns to exclude from the dependency graph. */
  ignore?: (string | RegExp)[];

  /**
   * When creating draft, automatically generate changelogs from conventional commits.
   *
   * When disabled (default), it requires you to run `generateChangelog()` to pre-generate changelogs before draft.
   *
   * @default false
   */
  conventionalCommits?: boolean;

  npm?: NpmPluginOptions;
}

interface SharedGoOptions {
  /**
   * Whether to publish this module (create git tags).
   *
   * @default true
   */
  publish?: boolean;
}

interface SharedNpmOptions {
  /** npm dist-tag used when publishing. */
  distTag?: string;
}

interface NpmPackageOptions extends SharedNpmOptions {
  /**
   * Extra names to publish the package under, e.g. an unscoped mirror of a scoped package.
   *
   * Aliases share the version, changelog, git tag, and dist-tag of the package.
   */
  alias?: string[];
}

export interface GroupOptions {
  /** Prerelease identifier appended to bumped versions (e.g. `alpha` → `1.1.0-alpha.0`). */
  prerelease?: string;

  /** all member packages will share the same type of version bump (e.g. when one package is bumped by a minor, other member packages will also be bumped by a minor) */
  syncBump?: boolean;

  /** when multiple packages in the group are published, only one git tag will be created (as well as GitHub release) */
  syncGitTag?: boolean;

  /** when multiple packages in the group share a directory, write one `CHANGELOG.md` entry for those released under the same version */
  syncChangelog?: boolean;

  /** npm-specific options. */
  npm?: SharedNpmOptions;

  /** go-specific options. */
  go?: SharedGoOptions;
}

export interface PackageOptions<Group extends string = string> {
  /** Prerelease identifier appended to bumped versions (e.g. `alpha` → `1.1.0-alpha.0`). */
  prerelease?: string;
  /** the group of this package, ignored if the group doesn't exist */
  group?: Group;

  /** npm-specific options. */
  npm?: NpmPackageOptions;

  /** go-specific options. */
  go?: SharedGoOptions;
}

export type TegamiPluginOption = TegamiPlugin | TegamiPluginOption[];

export interface TegamiPlugin {
  name: string;
  enforce?: "pre" | "default" | "post";

  /** When Tegami initializes. */
  init?(this: TegamiContext): Awaitable<void>;

  /** When Tegami CLI initializes, this runs before `resolve()`. */
  initCli?(this: TegamiContext, cli: TegamiCliRegistry): Awaitable<void>;

  /** Resolve workspace packages and dependency metadata into the shared graph. */
  resolve?(this: TegamiContext): Awaitable<void>;

  /** Called when Tegami creates an empty draft. */
  initDraft?(this: TegamiContext, draft: Draft): Awaitable<Draft | void | undefined>;

  /** Called when Tegami applies the draft. */
  applyDraft?(this: TegamiContext, draft: Draft): Awaitable<void>;

  /** Called when Tegami creates publish lock. */
  initPublishLock?(this: TegamiContext, opts: { lock: PublishLock; draft: Draft }): Awaitable<void>;

  /** Called when Tegami creates publish plan. */
  initPublishPlan?(
    this: TegamiContext,
    opts: { lock: PublishLock; plan: PublishPlan },
  ): Awaitable<void>;

  /**
   * Collect data before publishing a package.
   *
   * If multiple plugins return preflight data for the same package, only the first plugin will be considered.
   */
  publishPreflight?(
    this: TegamiContext,
    opts: { pkg: WorkspacePackage; plan: PublishPlan },
  ): Awaitable<PublishPreflight | void | undefined>;

  /** Called when all preflights finished */
  afterPreflight?(this: TegamiContext, opts: { plan: PublishPlan }): Awaitable<void>;

  /**
   * Publish package, return a result object indicating if the package is published, skipped, or failed. Return `undefined` if the package is not handled by this plugin.
   *
   * @deprecated create tasks extending `PackagePublishTask` from the `publishTasks` hook instead, this only runs for packages without a publish task.
   */
  publish?(
    this: TegamiContext,
    opts: { pkg: WorkspacePackage; plan: PublishPlan },
  ): Promise<PackagePublishResult | undefined | void>;

  /**
   * Create publish tasks for the plan, called in plugin order after preflights.
   *
   * Task creation must be side-effect free: tasks are also created (but not run) to
   * resolve publish plan status via their `status()` method.
   */
  publishTasks?(
    this: TegamiContext,
    opts: { plan: PublishPlan },
  ): Awaitable<
    PublishTask | (PublishTask | false | null | undefined)[] | false | null | undefined | void
  >;

  /**
   * Resolve publish plan status, used to check if the plan is finished successfully, or needs retries.
   *
   * @deprecated implement `status()` on tasks created from the `publishTasks` hook instead.
   */
  resolvePlanStatus?(
    this: TegamiContext,
    opts: { plan: PublishPlan },
  ): Awaitable<
    "success" | "pending" | undefined | void | Awaitable<"success" | "pending" | undefined>[]
  >;

  /** Called after preflights, before Tegami starts publishing the packages of a plan. */
  beforePublishAll?(this: TegamiContext, opts: { plan: PublishPlan }): Awaitable<void>;

  /** Called before a package will be published, return `false` to prevent from publishing. */
  willPublish?(
    this: TegamiContext,
    opts: { pkg: WorkspacePackage },
  ): Awaitable<false | void | undefined>;

  /** Called after a package is published successfully, or failed. */
  afterPublish?(
    this: TegamiContext,
    opts: { pkg: WorkspacePackage; plan: PublishPlan },
  ): Awaitable<void>;

  /** Called after all publishing finishes. */
  afterPublishAll?(this: TegamiContext, opts: { plan: PublishPlan }): Awaitable<void>;

  /** Called after `tegami version` returns a draft. */
  initCliDraft?(this: TegamiContext, draft: Draft): Awaitable<void>;

  /** Called after `tegami version` applies a draft. */
  applyCliDraft?(this: TegamiContext, draft: Draft): Awaitable<void>;
}

export type Awaitable<T> = T | Promise<T>;
export type RequireFields<Obj, K extends keyof Obj> = Obj & {
  [R in K]-?: NonNullable<Obj[R]>;
};

export interface PublishPreflight {
  /**
   * Whether the package should be published, the state **must only depend on local inputs** (e.g. local `package.json` or `publish-lock.yaml`).
   *
   * To note if the package is already published, hook `resolvePlanStatus` on plugins, or skip at publish-time.
   */
  shouldPublish: boolean;

  /**
   * Package ids that **must be** published before this one, this disallows circular dependency.
   *
   * It is okay to add unpublished packages, they will be ignored.
   */
  wait?: string[];

  /**
   * Package ids that **are preferred** to publish before this one, this allows circular dependency.
   *
   * It is okay to add unpublished packages, they will be ignored.
   */
  optionalWait?: string[];
}
