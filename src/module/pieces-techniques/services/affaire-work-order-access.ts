import { resolveAccessProfile } from "../../access-control/services/access-control.service"

export async function canReadWorkshopLinks(userId: number | undefined, companyModules?: readonly string[]) {
  const sources = ["affaires", "production"]
  if (!userId || (companyModules && !sources.every(key => companyModules.includes(key)))) return false
  const profile = await resolveAccessProfile(userId)
  return Boolean(profile && (profile.is_superadmin ||
    sources.every(key => profile.modules.some(entry => entry.allowed && entry.module_key === key))))
}
