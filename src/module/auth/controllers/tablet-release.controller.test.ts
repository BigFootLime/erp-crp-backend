import express from "express"
import request from "supertest"
import { afterEach, describe, expect, it, vi } from "vitest"
import { getTabletRelease } from "./tablet-release.controller"

const base = "https://erp-backend.croix-rousse-precision.fr/desktop-updates/android/"
const ok = {
  schemaVersion: 1, packageName: "fr.croixrousseprecision.cerp.tablet", versionCode: 20102,
  versionName: "2.1.2", url: base + "CERP-Tablette-2.1.2.apk", bytes: 945678, sha256: "a".repeat(64),
  certificateSha256: "b".repeat(64), sourceCommit: "c".repeat(40),
}
const app = express().get("/release", getTabletRelease)
afterEach(() => vi.unstubAllGlobals())

describe("guide Tablettes", () => {
  it("lit uniquement le manifeste public et ne transmet ni session ni paramètre", async () => {
    const read = vi.fn().mockResolvedValue(Response.json({ ...ok, extra: "ignore" }))
    vi.stubGlobal("fetch", read)
    const result = await request(app).get("/release?url=ignored").set("Cookie", "session=local").expect(200)
    expect(result.body).toEqual({ version: "2.1.2", url: ok.url })
    expect(result.headers["cache-control"]).toContain("no-store")
    expect(read).toHaveBeenCalledOnce()
    expect(read.mock.calls[0]?.[0]).toBe(base + "latest.json")
    expect(read.mock.calls[0]?.[1]).toMatchObject({ redirect: "error", credentials: "omit" })
    expect(JSON.stringify(read.mock.calls[0]?.[1])).not.toContain("session")
  })
  it.each([
    { schemaVersion: 2 }, { packageName: "autre" }, { versionCode: 0 }, { versionName: "1.0.1" },
    { url: ok.url.replace("https:", "http:") }, { url: ok.url + "?v=1" }, { url: "https://example.test/a.apk" },
    { bytes: 0 }, { bytes: 33554433 }, { sha256: "0" },
  ])("rejette un manifeste étranger ou incohérent %#", async invalid => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ ...ok, ...invalid })))
    const result = await request(app).get("/release").expect(503)
    expect(result.body.code).toBe("TABLET_RELEASE_UNAVAILABLE")
    expect(result.body).not.toHaveProperty("url")
  })
  it("ne transmet pas les erreurs, les redirections ou les réponses trop grandes", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValueOnce(new Error("privé"))
      .mockResolvedValueOnce(Response.redirect("https://example.test/"))
      .mockResolvedValueOnce(new Response("erreur", {status: 404}))
      .mockResolvedValueOnce(new Response("invalid"))
      .mockResolvedValueOnce(Response.json({ ...ok, note: "x".repeat(9000) })))
    for (let i = 0; i < 5; i++) {
      const result = await request(app).get("/release").expect(503)
      expect(result.text).not.toContain("privé")
      expect(result.body.code).toBe("TABLET_RELEASE_UNAVAILABLE")
    }
  })
})
