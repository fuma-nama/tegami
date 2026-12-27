import type { LogGenerator } from "../types";
import { formatPackageVersion } from "../utils/semver";

export function simpleGenerator(): LogGenerator {
  return {
    generate({ pkg, packageDraft }) {
      const { group } = pkg;
      const isShared =
        group?.options.syncChangelog &&
        group.packages.some((other) => other !== pkg && other.path === pkg.path);
      const lines = [
        `## ${formatPackageVersion(isShared ? group.name : pkg.name, pkg.version, packageDraft.npm?.distTag)}`,
        "",
      ];

      for (const entry of packageDraft.changelogs ?? []) {
        let sectionDepth = 4;
        if (entry.subject) lines.push(`### ${entry.subject}`, "");
        else sectionDepth--;

        for (const section of entry.sections) {
          const prefix = "#".repeat(sectionDepth);
          lines.push(`${prefix} ${section.title}`, "", section.content, "");
        }
      }

      return lines.join("\n").trim();
    },
  };
}
