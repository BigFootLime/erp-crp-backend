import { sharedDirectoryClient } from "../../../shared-directory/site-runtime"
import { HttpError } from "../../../utils/httpError"
import type { parseDevice } from "../../../utils/requestMeta"

export type AssignmentIdentity = {
  directorySession?: string
  meta?: ReturnType<typeof parseDevice> & {ip:string|null;user_agent:string|null}
}

// A local station capability does not prove that the Directory has paired this
// device to this site. Only the authenticated Directory response can do so.
export async function assertPairedDirectoryTablet(id:string, identity:AssignmentIdentity):Promise<void> {
  const directory=sharedDirectoryClient()
  if (!directory || !identity.meta) {
    throw new HttpError(503,"DIRECTORY_UNAVAILABLE","L’annuaire est indisponible. Réessayez dans un instant.")
  }
  if (!identity.directorySession) throw new HttpError(401,"DIRECTORY_SESSION_REQUIRED","Reconnectez-vous au CERP avant d’affecter la tablette.")
  try {
    const {devices}=await directory.call<{devices:{deviceId:string;status:string}[]}>("tablet-pin-admin-list",{
      directory_session:identity.directorySession, input:{}, meta:identity.meta,
    })
    if (devices.some(device=>device.deviceId===id && device.status==="paired")) return
  } catch(error) {
    const status=(error as {status?:number}|null)?.status
    if(status===401) throw new HttpError(401,"DIRECTORY_SESSION_REQUIRED","Reconnectez-vous au CERP avant d’affecter la tablette.")
    if(status===403) throw new HttpError(403,"STATION_ASSIGNMENT_DENIED","Demandez l’affectation à un administrateur des tablettes.")
    throw new HttpError(503,"DIRECTORY_UNAVAILABLE","L’annuaire est indisponible. Réessayez dans un instant.")
  }
  throw new HttpError(409,"STATION_PAIRING_REQUIRED","Appairez la tablette à ce site, puis actualisez la liste.")
}
