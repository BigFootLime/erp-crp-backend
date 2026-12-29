import { evidenceLabel, movementLabel } from "./asbuilt-labels"
import type { CerpDocumentContext } from "../../../shared/pdf/cerp-document"
import { renderWorkshopTable } from "../../../shared/pdf/workshop-document-blocks"
import { drawCerpRawBlock, drawCerpRawSection, renderCerpRawBody } from "../../../shared/pdf/raw-document-body"
import { documentColors } from "../../../shared/pdf/document-appearance"
const C = documentColors("qualite")

import type { AsBuiltPreview } from "../types/asbuilt.types"

function formatDateFR(iso: string | null | undefined): string {
  if (!iso) return "-"
  const raw = String(iso)
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (m) return `${m[3]}/${m[2]}/${m[1]}`

  const d = new Date(raw)
  if (Number.isNaN(d.getTime())) return raw
  const dd = String(d.getDate()).padStart(2, "0")
  const mm = String(d.getMonth() + 1).padStart(2, "0")
  const yyyy = d.getFullYear()
  return `${dd}/${mm}/${yyyy}`
}

function n(value: number | null | undefined, unit?: string | null): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "-"
  const formatted = value.toLocaleString("fr-FR", { maximumFractionDigits: 6 })
  return unit ? `${formatted} ${unit}` : formatted
}

async function renderPdfToBuffer(args: { creationDate: Date; reference: string; render: (doc: PDFKit.PDFDocument) => void }): Promise<Buffer> {
  return renderCerpRawBody({ module:"qualite",documentType:"Dossier de lot — conformité",name:args.reference,
    code:args.reference,status:"Traçabilité enregistrée",generatedAt:formatDateFR(args.creationDate.toISOString()),
    title:`Dossier de lot ${args.reference}`,subject:"Dossier as-built et preuves de conformité",creationDate:args.creationDate },args.render)
}

/** Data here comes only from the authorized snapshot, including its filtered operator names. */
function renderEvidence(ctx: CerpDocumentContext, p: AsBuiltPreview) {
  const e = p.enrichment
  function table(title: string, columns: [string, number][], rows: string[][] | undefined) {
    if (!rows?.length) return
    renderWorkshopTable(ctx, {
      title,
      bodySize: 9.5,
      padding: 6,
      columns: columns.map(([label, flex], index) => ({ key: label, label, flex, bold: index === 0 })),
      rows: rows.map(row => ({ cells: Object.fromEntries(columns.map(([key], i) => [key, row[i] || "—"])) })),
    })
  }
  table("Définition technique figée", [["OF", 2], ["Indice", 1], ["Plan", 3]], e?.technical_versions.map(v => [
    v.of_numero, v.indice ?? "—", (v.plan_reference ?? "—") + (v.snapshot_sha256 ? "" : "\nDéfinition figée non documentée"),
  ]))
  table("Lots matière réellement consommés", [["Article", 1.5], ["Lot", 2], ["Quantité", 1], ["OF", 1.5], ["Date", 1.2]], e?.consumed_lots.map(c => [
    c.article_code, c.lot_code + (c.supplier_lot_code ? "\nFournisseur · " + c.supplier_lot_code : ""),
    n(c.qty, c.unit) + (c.status === "COMPENSATED" ? "\nCompensé" : ""), c.of_numero, formatDateFR(c.effective_at),
  ]))
  table("Ordres de fabrication", [["OF", 1.8], ["Pièce", 2.8], ["Statut", 1.4]], p.ofs.map(o => [
    o.numero + (o.link_kind === "SUBCONTRACT_RETURN" ? "\nRetour de sous-traitance" : ""),
    o.piece_code + (o.receipt_number ? "\n" + o.receipt_number + "\nQuantité isolée · " + n(o.received_qty,o.received_unit) : ""),
    evidenceLabel(o.statut),
  ]))
  table("Opérations et machines", [["OF et phase", 2.1], ["Machine", 1.2], ["Opérateurs", 1.8], ["Pointages", 1], ["Réalisé / prévu", 1.5]], e?.operations.map(o => [
    o.of_numero + " · PH" + String(o.phase ?? 0).padStart(2, "0") + (o.designation ? "\n" + o.designation : ""),
    o.machine_code ?? "—", o.operators.join(", "), String(o.clocking_count), n(o.real_minutes) + " / " + n(o.planned_minutes) + " min",
  ]))
  table("Réceptions de production", [["OF", 1.7], ["Date", 1.3], ["Bon", 0.9], ["Rebut", 0.9], ["Retouche", 1], ["Qualité", 1.4]], e?.production_receipts.map(r => [
    r.of_numero, formatDateFR(r.created_at), n(r.qty_ok), n(r.qty_scrap), n(r.qty_rework), evidenceLabel(r.quality_status),
  ]))
  table("Mouvements de stock", [["Mouvement", 1.7], ["Nature", 1.75], ["Statut", 1.4], ["Quantité", 1], ["Date", 1.2]], e?.stock_movements.map(m => [
    m.movement_no ?? m.movement_id, movementLabel(m.movement_type,m.reason_code), evidenceLabel(m.status) + (m.reversal_of_id ? "\nCompensation" : ""),
    n(m.qty, m.unit), formatDateFR(m.effective_at),
  ]))
  table("Contrôles qualité", [["Contrôle", 1.7], ["Verdict", 1.2], ["Quantités", 1.9], ["Plan", 1.5], ["Date", 1.25]], e?.controls.map(c => [
    (c.reference ?? c.control_id) + (c.control_type ? "\n" + evidenceLabel(c.control_type) : ""), evidenceLabel(c.verdict ?? c.verdict_computed),
    "Contrôlé · " + n(c.qty_controlled, c.unit) + "\nConforme · " + n(c.qty_conforming, c.unit),
    "v" + (c.plan_version ?? "—") + (c.plan_snapshot_sha256 ? "" : "\nPlan figé non documenté"), formatDateFR(c.control_date),
  ]))
  table("Mesures, instruments et certificats", [["Caractéristique", 1.8], ["Mesure et tolérance", 1.7], ["Résultat", 1.1], ["Instrument et certificat", 2.3], ["Date", 1.2]], e?.measurements.map(m => {
    const tolerance = m.tolerance_min !== null || m.tolerance_max !== null
      ? "\n[" + n(m.tolerance_min) + " ; " + n(m.tolerance_max) + "]" : ""
    const certificate = m.instrument_id === null ? "" : m.certificate_valid_at_measure
      ? "\nCertificat " + (m.certificate_number ?? m.certificate_id?.slice(0, 8) ?? "—") + " valide"
      : "\nAUCUN CERTIFICAT CONFORME VALIDE À LA DATE"
    return [m.characteristic, n(m.measured_value, m.unit) + tolerance, m.result ?? "—",
      (m.instrument_code || "SANS INSTRUMENT DÉCLARÉ") + certificate, formatDateFR(m.measured_at)]
  }))
  table("Décisions de libération", [["Décision", 1.4], ["Verdict", 1.2], ["Quantité", 1.2], ["Dérogation", 1.4], ["Date", 1.2]], e?.release_decisions.map(d => [
    evidenceLabel(d.decision), evidenceLabel(d.verdict), n(d.qty, d.unit), d.derogation_code ?? "—", formatDateFR(d.decided_at),
  ]))
  table("Dérogations", [["Code", 1.5], ["Statut et type", 1.7], ["Consommé / maximum", 2], ["Fin de validité", 1.4]], e?.derogations.map(d => [
    d.code, evidenceLabel(d.status) + (d.derogation_type ? "\n" + evidenceLabel(d.derogation_type) : ""), n(d.consumed_qty, d.unit) + " / " + n(d.max_qty, d.unit), formatDateFR(d.valid_to),
  ]))
  table("Non-conformités", [["Référence", 1.6], ["État", 1.1], ["Gravité", 1], ["Quantité", 0.9], ["Détectée le", 1.2], ["Échéance", 1.2]], p.non_conformities.map(nc => [
    nc.reference, evidenceLabel(nc.status), evidenceLabel(nc.severity), n(nc.qty, nc.unit), formatDateFR(nc.detection_date), formatDateFR(nc.due_date),
  ]))
  table("Constat et cause", [["Fiche",1.3],["Constat",2.5],["Cause",2.3]],
    p.non_conformities.filter(nc => nc.description || nc.root_cause).map(nc => [
      nc.reference, nc.description, nc.root_cause || "Non renseignée",
    ]))
  table("Décisions et mouvements confirmés", [["Fiche",1.6], ["Décision",2.2], ["Quantité",1.1], ["Mouvement",1.65], ["Date",1.25]],
    p.non_conformities.flatMap(nc => (nc.dispositions ?? []).map(d => [
      nc.reference,evidenceLabel(d.type) + (d.derogation_code ? "\n" + d.derogation_code : ""),
      n(d.qty,d.unit),d.movement_no ?? "—",formatDateFR(d.decided_at),
    ])))
  table("Allocations de livraison", [["BL", 1.5], ["Désignation", 3], ["Quantité", 1.5]], e?.allocations.map(a => [
    a.bon_livraison_numero, (a.designation ?? "—") + (a.stock_movement_line_id ? "" : "\nSANS MOUVEMENT DE SORTIE"), n(a.qty, a.unit),
  ]))
  table("Bons de livraison", [["BL", 2], ["Statut", 2], ["Réception signée le", 2]], p.bon_livraisons.map(bl => [
    bl.numero, evidenceLabel(bl.statut), formatDateFR(bl.reception_date_signature),
  ]))
  table("Preuves de livraison", [["BL", 1.7], ["Preuve", 1.5], ["Reçu par", 2], ["Date", 1.3]], e?.delivery_proofs.map(pr => [
    pr.bon_livraison_numero, pr.proof_type ?? "—", pr.received_by_name ?? "—", formatDateFR(pr.delivered_at),
  ]))
  table("Versions précédentes du dossier", [["Version", 1], ["Statut", 1.5], ["Générée par", 2], ["Date", 1.3]], p.pack_versions.map(v => [
    "v" + v.version, evidenceLabel(v.status), v.generated_by?.label ?? "—", formatDateFR(v.generated_at),
  ]))
  ctx.notes("Les mentions de données manquantes signalent des lacunes dans les preuves disponibles à la date de référence.")
}

function drawKeyValue(doc: PDFKit.PDFDocument, key: string, value: string) {
  doc.font("Helvetica-Bold").text(key, { continued: true })
  doc.font("Helvetica").text(` ${value}`)
}

function section(doc: PDFKit.PDFDocument, title: string) {
  drawCerpRawSection(doc,title,"qualite")
}

/**
 * Rendu du dossier as-built (#142).
 *
 * Le PDF porte désormais tout ce qu'exige un dossier de conformité opposable :
 * version, date de génération, date de référence (`as_of`), périmètre, auteur
 * autorisé, références des preuves et liste explicite de ce qui manque.
 * L'empreinte du PDF lui-même n'est pas imprimée dans le PDF (elle est
 * calculée sur le fichier fini et conservée en base) : un document ne peut pas
 * contenir son propre hachage.
 */
export async function svcRenderAsbuiltPdf(args: {
  preview: AsBuiltPreview
  version: number
  generatedAt: Date
  authorLabel?: string
  signataireLabel: string
  commentaire: string | null
}): Promise<Buffer> {
  const p = args.preview
  const e = p.enrichment

  return renderPdfToBuffer({
    creationDate: args.generatedAt,
    reference: p.lot.lot_code,
    render: (doc) => {
      doc.fontSize(10).font("Helvetica")
      if (drawCerpRawBlock(doc, ctx => {
        ctx.legalStrip([
          { label: "Lot", value: p.lot.lot_code },
          ...(p.lot.supplier_lot_code ? [{ label: "Lot fournisseur", value: p.lot.supplier_lot_code }] : []),
          { label: "Statut qualité du lot", value: evidenceLabel(e?.lot_status.current) },
          ...p.ofs.flatMap(o => o.remaining_isolated_qty == null ? [] : [
            { label: "Solde isolé", value: n(o.remaining_isolated_qty, o.received_unit) },
          ]),
          { label: "Version du dossier", value: String(args.version) },
        ])
        ctx.y += 6
        ctx.fieldsGrid([
          { label: "Article", value: `${p.lot.article_code} - ${p.lot.article_designation}` },
          { label: "Périmètre", value: `${p.ofs.length} OF, ${p.bon_livraisons.length} BL, ${e?.controls.length ?? 0} contrôle(s)` },
          { label: "Généré par", value: args.authorLabel ?? args.signataireLabel },
          ...(args.authorLabel && args.authorLabel !== args.signataireLabel ? [{label:"Signataire prévu",value:args.signataireLabel}] : []),
          { label: "Généré le", value: formatDateFR(args.generatedAt.toISOString()) },
          { label: "Date de référence UTC", value: args.generatedAt.toISOString() },
          ...(p.personal_data_masked ? [{ label: "Données personnelles", value: "Opérateurs pseudonymisés (RGPD)" }] : []),
        ])
        if (args.commentaire?.trim()) ctx.notes(`Commentaire : ${args.commentaire.trim()}`)

        const warnings = p.coverage_warnings ?? []
        if (!warnings.length) {
          ctx.section("Avertissements de couverture")
          ctx.notes("Aucune lacune détectée sur le périmètre analysé.")
        } else {
          const levels = { info: "Information", warning: "Attention", danger: "Danger" }
          renderWorkshopTable(ctx, {
            title: "Avertissements de couverture", padding: 6, bodySize: 9.5,
            columns: [{ key: "level", label: "Niveau", flex: 1.2, bold: true }, { key: "message", label: "Constat", flex: 4.8 }],
            rows: warnings.map(w => ({ severity: w.level, cells: { level: levels[w.level] ?? w.level, message: w.message } })),
          })
        }

        ctx.section("Synthèse")
        ctx.legalStrip([
          { label: "OF liés", value: String(p.ofs.length) },
          { label: "Lots matière consommés", value: String(e?.consumed_lots.length ?? 0) },
          { label: "Opérations", value: String(e?.operations.length ?? 0) },
          { label: "Réceptions de production", value: String(e?.production_receipts.length ?? 0) },
        ])
        ctx.y += 5
        ctx.fieldsGrid([
          { label: "Mouvements de stock", value: String(e?.stock_movements.length ?? 0) },
          { label: "Contrôles / mesures", value: `${e?.controls.length ?? 0} / ${e?.measurements.length ?? 0}` },
          { label: "Allocations de livraison", value: String(e?.allocations.length ?? 0) },
          { label: "Non-conformités", value: String(p.non_conformities.length) },
          { label: "Ouvertes", value: String(p.checks.open_non_conformities) },
          { label: "En retard", value: String(p.checks.overdue_non_conformities) },
        ])
        renderEvidence(ctx, p)
      })) return

      // Existing archive editions retain their original flow and wording.
      drawKeyValue(doc, "Lot :", p.lot.lot_code)
      drawKeyValue(doc, "Article :", `${p.lot.article_code} - ${p.lot.article_designation}`)
      if (p.lot.supplier_lot_code) drawKeyValue(doc, "Lot fournisseur :", p.lot.supplier_lot_code)
      drawKeyValue(doc, "Statut qualite du lot :", e?.lot_status.current ?? "-")
      drawKeyValue(doc, "Version du dossier :", String(args.version))
      drawKeyValue(doc, "Genere le :", formatDateFR(args.generatedAt.toISOString()))
      drawKeyValue(doc, "Date de reference (as of) :", args.generatedAt.toISOString())
      drawKeyValue(doc, "Genere par :", args.authorLabel ?? args.signataireLabel)
      if (args.authorLabel && args.authorLabel !== args.signataireLabel) drawKeyValue(doc,"Signataire prevu :",args.signataireLabel)
      drawKeyValue(
        doc,
        "Perimetre :",
        `${p.ofs.length} OF, ${p.bon_livraisons.length} BL, ${e?.controls.length ?? 0} controle(s)`
      )
      if (p.personal_data_masked) {
        drawKeyValue(doc, "Donnees personnelles :", "operateurs pseudonymises (RGPD)")
      }
      if (args.commentaire && args.commentaire.trim()) {
        drawKeyValue(doc, "Commentaire :", args.commentaire.trim())
      }

      /* Avertissements en TÊTE : un dossier qui tait ses lacunes est un faux. */
      const warnings = p.coverage_warnings ?? []
      if (warnings.length) {
        section(doc, "Avertissements de couverture")
        for (const w of warnings) {
          doc.fillColor(w.level === "danger" ? "#b91c1c" : "#92400e")
          doc.text(`- [${w.level.toUpperCase()}] ${w.message}`)
        }
        doc.fillColor(C.ink)
      } else {
        section(doc, "Avertissements de couverture")
        doc.text("- Aucune lacune detectee sur le perimetre analyse.")
      }

      section(doc, "Synthese")
      doc.text(`OF lie(s): ${p.ofs.length}`)
      doc.text(`Lots matiere consommes: ${e?.consumed_lots.length ?? 0}`)
      doc.text(`Operations: ${e?.operations.length ?? 0}`)
      doc.text(`Receptions de production: ${e?.production_receipts.length ?? 0}`)
      doc.text(`Mouvements de stock: ${e?.stock_movements.length ?? 0}`)
      doc.text(`Controles: ${e?.controls.length ?? 0} / mesures: ${e?.measurements.length ?? 0}`)
      doc.text(`Allocations de livraison: ${e?.allocations.length ?? 0}`)
      doc.text(
        `Non-conformites: ${p.non_conformities.length} (ouvertes: ${p.checks.open_non_conformities}, en retard: ${p.checks.overdue_non_conformities})`
      )

      if (e?.technical_versions.length) {
        section(doc, "Definition technique figee")
        for (const v of e.technical_versions) {
          doc.text(
            `- OF ${v.of_numero} : indice ${v.indice ?? "-"}, plan ${v.plan_reference ?? "-"}` +
              (v.snapshot_sha256 ? "" : " [DEFINITION FIGEE NON DOCUMENTEE]")
          )
        }
      }

      if (e?.consumed_lots.length) {
        section(doc, "Lots matiere reellement consommes")
        for (const c of e.consumed_lots) {
          doc.text(
            `- ${c.article_code} lot ${c.lot_code}` +
              (c.supplier_lot_code ? ` (fournisseur ${c.supplier_lot_code})` : "") +
              ` : ${n(c.qty, c.unit)} sur OF ${c.of_numero} le ${formatDateFR(c.effective_at)}` +
              (c.status === "COMPENSATED" ? " [COMPENSE]" : "")
          )
        }
      }

      if (p.ofs.length) {
        section(doc, "Ordres de fabrication")
        for (const of of p.ofs) {
          doc.text(`- OF ${of.numero} (${of.statut}) - Piece: ${of.piece_code}`)
        }
      }

      if (e?.operations.length) {
        section(doc, "Operations et machines")
        for (const op of e.operations) {
          const machine = op.machine_code ? `${op.machine_code}` : "-"
          const operators = op.operators.length ? op.operators.join(", ") : "-"
          doc.text(
            `- OF ${op.of_numero} PH${String(op.phase ?? 0).padStart(2, "0")} ${op.designation ?? ""} ` +
              `| machine ${machine} | ${op.clocking_count} pointage(s) | ${operators} | ` +
              `realise ${n(op.real_minutes)} min (prevu ${n(op.planned_minutes)})`
          )
        }
      }

      if (e?.production_receipts.length) {
        section(doc, "Receptions de production")
        for (const r of e.production_receipts) {
          doc.text(
            `- OF ${r.of_numero} le ${formatDateFR(r.created_at)} : ` +
              `OK ${n(r.qty_ok)}, rebut ${n(r.qty_scrap)}, retouche ${n(r.qty_rework)} [${r.quality_status ?? "-"}]`
          )
        }
      }

      if (e?.stock_movements.length) {
        section(doc, "Mouvements de stock")
        for (const m of e.stock_movements) {
          doc.text(
            `- ${m.movement_type} ${m.movement_no ?? m.movement_id} (${m.status}) ` +
              `${n(m.qty, m.unit)} le ${formatDateFR(m.effective_at)}` +
              (m.reversal_of_id ? " [COMPENSATION]" : "")
          )
        }
      }

      if (e?.controls.length) {
        section(doc, "Controles qualite")
        for (const c of e.controls) {
          doc.text(
            `- ${c.reference ?? c.control_id} (${c.control_type ?? "-"}) le ${formatDateFR(c.control_date)} : ` +
              `verdict ${c.verdict ?? c.verdict_computed ?? "-"} | ` +
              `controle ${n(c.qty_controlled, c.unit)}, conforme ${n(c.qty_conforming, c.unit)} | ` +
              `plan v${c.plan_version ?? "-"}` +
              (c.plan_snapshot_sha256 ? "" : " [PLAN FIGE NON DOCUMENTE]")
          )
        }
      }

      if (e?.measurements.length) {
        section(doc, "Mesures, instruments et certificats")
        for (const m of e.measurements) {
          const tol =
            m.tolerance_min !== null || m.tolerance_max !== null
              ? ` [${n(m.tolerance_min)} ; ${n(m.tolerance_max)}]`
              : ""
          const instrument = m.instrument_code
            ? `${m.instrument_code}`
            : "SANS INSTRUMENT DECLARE"
          const cert =
            m.instrument_id === null
              ? ""
              : m.certificate_valid_at_measure
                ? ` | certificat ${m.certificate_number ?? m.certificate_id?.slice(0, 8) ?? "-"} valide`
                : " | AUCUN CERTIFICAT CONFORME VALIDE A LA DATE"
          doc.text(
            `- ${m.characteristic} : ${n(m.measured_value, m.unit)}${tol} -> ${m.result ?? "-"} | ` +
              `${instrument}${cert} | ${formatDateFR(m.measured_at)}`
          )
        }
      }

      if (e?.release_decisions.length) {
        section(doc, "Decisions de liberation")
        for (const d of e.release_decisions) {
          doc.text(
            `- ${d.decision ?? "-"} (${d.verdict ?? "-"}) ${n(d.qty, d.unit)} le ${formatDateFR(d.decided_at)}` +
              (d.derogation_code ? ` | derogation ${d.derogation_code}` : "")
          )
        }
      }

      if (e?.derogations.length) {
        section(doc, "Derogations")
        for (const d of e.derogations) {
          doc.text(
            `- ${d.code} (${d.status}${d.derogation_type ? `, ${d.derogation_type}` : ""}) : ` +
              `${n(d.consumed_qty, d.unit)} / ${n(d.max_qty, d.unit)}` +
              (d.valid_to ? `, valide jusqu'au ${formatDateFR(d.valid_to)}` : "")
          )
        }
      }

      if (p.non_conformities.length) {
        section(doc, "Non-conformites")
        for (const nc of p.non_conformities) {
          const due = nc.due_date ? `, echeance: ${formatDateFR(nc.due_date)}` : ""
          doc.text(`- ${nc.reference} (${evidenceLabel(nc.status)}, ${evidenceLabel(nc.severity)}) ${n(nc.qty,nc.unit)}${due}`)
          if (nc.description) doc.text(nc.description)
          if (nc.root_cause) doc.text(nc.root_cause)
          for (const d of nc.dispositions ?? []) doc.text([evidenceLabel(d.type),n(d.qty,d.unit),d.movement_no,d.derogation_code].filter(Boolean).join(" - "))
        }
      }

      if (e?.allocations.length) {
        section(doc, "Allocations de livraison")
        for (const a of e.allocations) {
          doc.text(
            `- BL ${a.bon_livraison_numero} : ${n(a.qty, a.unit)} (${a.designation ?? "-"})` +
              (a.stock_movement_line_id ? "" : " [SANS MOUVEMENT DE SORTIE]")
          )
        }
      }

      if (p.bon_livraisons.length) {
        section(doc, "Bons de livraison")
        for (const bl of p.bon_livraisons) {
          const sig = bl.reception_date_signature
            ? `, reception signee: ${formatDateFR(bl.reception_date_signature)}`
            : ""
          doc.text(`- BL ${bl.numero} (${bl.statut})${sig}`)
        }
      }

      if (e?.delivery_proofs.length) {
        section(doc, "Preuves de livraison")
        for (const pr of e.delivery_proofs) {
          doc.text(
            `- BL ${pr.bon_livraison_numero} : ${pr.proof_type ?? "-"} le ${formatDateFR(pr.delivered_at)}` +
              (pr.received_by_name ? ` (recu par ${pr.received_by_name})` : "")
          )
        }
      }

      if (p.pack_versions.length) {
        section(doc, "Versions precedentes du dossier")
        for (const v of p.pack_versions) {
          doc.text(
            `- v${v.version} (${v.status}) generee le ${formatDateFR(v.generated_at)} par ${v.generated_by?.label ?? "-"}`
          )
        }
      }

      doc.moveDown(1)
      doc
        .fontSize(8)
        .fillColor(C.steel)
        .text(
          "Document genere automatiquement par CERP. Les elements marques MANQUANTE ou SANS ... signalent une lacune de donnees reelle, non une erreur de generation."
        )
      doc.fillColor(C.ink)
    },
  })
}
