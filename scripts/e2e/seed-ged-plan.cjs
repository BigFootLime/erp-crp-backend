// Synthetic one-page drawings for disposable browser tests. Each document
// has one business parent. Sharing a document between the portal, a component
// and two assemblies would deliberately make delivery ambiguous to the GED.
const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const { PDFDocument, StandardFonts, rgb } = require("pdf-lib");

async function ensureIsolatedGedBlob(storageKey, content) {
  const root = process.env.CERP_GED_VAULT_ROOT;
  if (!root) throw new Error("CERP_GED_VAULT_ROOT is required for the isolated GED fixture");
  const target = path.resolve(root, storageKey);
  const resolvedRoot = path.resolve(root);
  if (!target.startsWith(`${resolvedRoot}${path.sep}`)) throw new Error("GED fixture escaped its isolated root");
  await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  const existing = await fs.readFile(target).catch(() => null);
  if (existing) {
    if (!existing.equals(content)) throw new Error("GED fixture hash path contains different content");
    return;
  }
  await fs.writeFile(target, content, { flag: "wx", mode: 0o600 });
}

async function syntheticDrawing(label) {
  const pdf = await PDFDocument.create({ updateMetadata: false });
  const page = pdf.addPage([680, 460]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const ink = rgb(0.06, 0.21, 0.32);
  page.drawRectangle({ x: 24, y: 24, width: 632, height: 412, borderWidth: 1, borderColor: ink });
  page.drawText(label, { font, size: 22, x: 44, y: 394, color: ink });
  page.drawText("ESSAI CERP    /    PLAN FICTIF    /    NE PAS FABRIQUER", { font, size: 13, x: 44, y: 49, color: ink });
  for (const size of [130, 94, 43]) page.drawCircle({ x: 340, y: 226, size, borderColor: ink, borderWidth: 1.5 });
  for (let i = 0; i < 6; i++) {
    const angle = i * Math.PI / 3;
    page.drawCircle({ x: 340 + 112 * Math.cos(angle), y: 226 + 112 * Math.sin(angle), size: 9, borderColor: ink, borderWidth: 1.2 });
  }
  return Buffer.from(await pdf.save({ useObjectStreams: false }));
}

async function seedPlan(client, { prefix, label, parentType, parentId, role }) {
  const url = new URL(process.env.DATABASE_URL || "http://invalid");
  if (process.env.CERP_E2E_ISOLATED !== "1" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    || url.pathname !== "/cerp_test" || !/^\d{8}$/.test(prefix)) throw Error("Isolated GED plan fixture required");
  const uid = n => `${prefix}-0000-4000-8000-00000000000${n}`;
  const name = `plan-${label.toLowerCase().replaceAll("-", "")}.pdf`;
  const title = `Plan applicable E2E ${label}`;
  const content = await syntheticDrawing(title);
  const digest = crypto.createHash("sha256").update(content).digest("hex");
  const key = `vault/sha256/${digest.slice(0, 2)}/${digest.slice(2, 4)}/${digest}`;
  await ensureIsolatedGedBlob(key, content);
  const { rows: [actor] } = await client.query("SELECT id FROM public.users WHERE username='KEENAN'");
  await client.query(
    `INSERT INTO public.ged_blobs (id,sha256,size_bytes,mime_type,storage_key,created_by)
     VALUES ($1,$2,$3,'application/pdf',$4,$5) ON CONFLICT (id) DO NOTHING`,
    [uid(4), digest, content.length, key, actor.id]
  );
  await client.query(
    `INSERT INTO public.ged_documents (id,code,class_key,title,description,created_by)
     VALUES ($1,$2,'PLAN_CLIENT',$3,'Document synthétique strictement isolé',$4) ON CONFLICT (id) DO NOTHING`,
    [uid(5), "GED-E2E-" + label.replaceAll("-", "") + "-PLAN", title, actor.id]
  );
  await client.query(
    `INSERT INTO public.ged_upload_sessions (
       id,class_key,document_id,title,status,sha256,size_bytes,mime_type,original_name,
       created_by,expires_at,scan_status,quarantine_status,scan_provider,signature_version,
       scan_duration_ms,scan_attempts,scanned_at)
     VALUES ($1,'PLAN_CLIENT',$2,$3,'PUBLISHED',$4,$5,'application/pdf',$6,$7,
       '2099-01-01T00:00:00Z','clean','released','isolated-e2e-scanner','E2E-SIGNATURES-1',1,1,now())
     ON CONFLICT (id) DO NOTHING`,
    [uid(6), uid(5), title, digest, content.length, name, actor.id]
  );
  await client.query(
    `INSERT INTO public.ged_document_versions (
       id,document_id,version_number,status,blob_id,original_name,change_reason,created_by,
       submitted_at,submitted_by,approved_at,approved_by,published_at,upload_session_id)
     VALUES ($1,$2,1,'APPLICABLE',$3,$4,$5,$6,now(),$6,now(),
       (SELECT id FROM public.users WHERE username='E2E_QUALITY'),now(),$7) ON CONFLICT (id) DO NOTHING`,
    [uid(7), uid(5), uid(4), name, "Preuve E2E " + label, actor.id, uid(6)]
  );
  await client.query("UPDATE public.ged_documents SET current_version_id=$1,updated_at=now() WHERE id=$2", [uid(7), uid(5)]);
  await client.query(
    `INSERT INTO public.ged_document_links (id,document_id,entity_type,entity_id,link_role,created_by)
     VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (document_id,entity_type,entity_id,link_role) DO NOTHING`,
    [uid(8), uid(5), parentType, parentId, role, actor.id]
  );
}

module.exports = { seedPlan };
