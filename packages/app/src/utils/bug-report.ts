import { RELEASES_BASE_URL } from "@/desktop/updates/desktop-updates";
import { resolveAppVersion } from "@/utils/app-version";
import { openExternalUrl } from "@/utils/open-external-url";

// Replaces the trailing "releases" segment: reports go to the repository that ships this build.
const BUG_REPORT_FORM = new URL("issues/new", RELEASES_BASE_URL);

/**
 * The bug report form, with the version field filled in so a Nightly or a Stable build names
 * itself. Field ids come from .github/ISSUE_TEMPLATE/bug-report.yml.
 */
export function buildBugReportUrl(appVersion: string | null): string {
  const url = new URL(BUG_REPORT_FORM);
  url.searchParams.set("template", "bug-report.yml");
  if (appVersion) {
    url.searchParams.set("paseo-version", appVersion);
  }
  return url.toString();
}

export function openBugReport(): void {
  void openExternalUrl(buildBugReportUrl(resolveAppVersion()));
}
