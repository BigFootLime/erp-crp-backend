import { z } from "zod"

// Déclaration des Méthodes. Aucun lien commercial ni prix ne découle de ce choix.
export const timeOriginSchema = z.enum(["DEVIS", "CLIPPER", "METHODES", "CHRONOMETRAGE"])
export type TimeOrigin = z.infer<typeof timeOriginSchema>

/** Un ancien client peut corriger un temps sans connaître l'origine précédente.
 * Dans ce cas la valeur ne peut plus être attribuée à cette origine. */
export function resolveTimeOrigin(value: TimeOrigin | null | undefined, durationsChanged: boolean) {
  return value === undefined && durationsChanged ? null : value
}
