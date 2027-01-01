import { sharedDirectoryClient, sharedDirectorySite } from "../../../shared-directory/site-runtime";

/** Same decision for the access overview and for every common-rights write. */
export function commonRightsReadOnly(): boolean {
  return Boolean(sharedDirectoryClient()) && sharedDirectorySite() !== "cerp_prod";
}
