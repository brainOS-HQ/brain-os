// Environment switches shared by usage counting and the update check. No
// imports: anything may use this file without reaching the usage module.

/** CI markers (RUN_ID left out on purpose: too common outside CI). */
export const CI_VARS = ["CI", "CONTINUOUS_INTEGRATION", "GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE", "BUILD_NUMBER", "TF_BUILD", "TEAMCITY_VERSION", "CODEBUILD_BUILD_ID", "JENKINS_URL"] as const;

/** Set and not "", "0" or "false". */
export function truthy(v: string | undefined): boolean {
  if (v === undefined) return false;
  const t = v.trim().toLowerCase();
  return t !== "" && t !== "0" && t !== "false";
}

export const isCi = (env: Record<string, string | undefined>): boolean => CI_VARS.some((k) => truthy(env[k]));
