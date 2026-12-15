import { z } from "zod"

// Même canal et mêmes limites que le client Android ApkUpdateDescriptor.
const directory = "https://erp-backend.croix-rousse-precision.fr/desktop-updates/android/"
const maxManifestBytes = 8192
const manifest = z.object({
  schemaVersion: z.literal(1),
  packageName: z.literal("fr.croixrousseprecision.cerp.tablet"),
  versionCode: z.number().int().positive(),
  versionName: z.string().regex(/^\d{1,3}\.\d{1,3}\.\d{1,3}$/),
  url: z.string(),
  bytes: z.number().int().positive().max(32 * 1024 * 1024),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).refine(value => value.url === directory + "CERP-Tablette-" + value.versionName + ".apk")

export async function readTabletRelease(): Promise<{version: string, url: string}> {
  const response = await fetch(directory + "latest.json", {
    redirect: "error", credentials: "omit", signal: AbortSignal.timeout(4500),
    headers: { Accept: "application/json", "Cache-Control": "no-cache" },
  })
  if (!response.ok || !response.body || !/^application\/json(?:;|$)/i.test(response.headers.get("content-type") ?? "")) {
    await response.body?.cancel()
    throw new Error("TABLET_RELEASE_UNAVAILABLE")
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      length += chunk.value.byteLength
      if (length > maxManifestBytes) {
        await reader.cancel()
        throw new Error("TABLET_RELEASE_TOO_LARGE")
      }
      chunks.push(chunk.value)
    }
  } finally {
    reader.releaseLock()
  }
  const release = manifest.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")))
  return { version: release.versionName, url: release.url }
}
