import { describe, expect, it } from "vitest"
import { sameOfVersion } from "../domain/of-version-token"

describe("GRP-01 • version des OF sources et du producteur", () => {
  const pg = "2026-12-15 13:45:06.25565+00"
  it.each(["2026-12-15T13:45:06.255650Z",pg,"2026-12-15T14:45:06.255650+01:00"])(
    "conserve les microsecondes lorsque seul le format varie (%s)", token => expect(sameOfVersion(pg,token)).toBe(true))
  it.each(["2026-12-15T13:45:06.255651Z","2026-12-15T13:45:06.255649Z","2026-12-15T13:45:06.255Z",
    "2026-12-15T13:45:06.25565","2026-12-15T13:45:06.2556500Z","2026-12-15T13:45:06.255650+01:00",
    "2026-02-31T13:45:06.255650Z","", "demain"])(
    "refuse une version différente ou invalide (%s)", token => expect(sameOfVersion(pg,token)).toBe(false))
  it("n’assimile pas deux versions inconnues",()=>expect(sameOfVersion("", "")).toBe(false))
  it("conserve un instant exact à la seconde",()=>expect(sameOfVersion("2026-12-15 13:45:06+00","2026-12-15T13:45:06.000000Z")).toBe(true))
})
