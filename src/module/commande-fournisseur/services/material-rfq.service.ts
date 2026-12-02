import { readIssuerParty } from "../../../shared/documents/issuer-identity.repository";
import { sendTransactionalEmail } from "../../../shared/email/resend.service";
import { renderCerpDocument } from "../../../shared/pdf/cerp-document";
import { formatDateFR, quantity } from "../../../shared/pdf/format-fr";
import { issuerIdentityLine, pickMention } from "../../../shared/pdf/legal-mentions";
import type { AuditContext } from "../repository/commande-fournisseur.repository";
import {
  claimMaterialRfqDispatch, finishMaterialRfqDispatch, prepareMaterialRfqDispatch, readFrozenMaterialRfqPdf,
} from "../repository/material-rfq-delivery.repository";
import { readMaterialRfq, type MaterialRfq } from "../repository/material-rfq.repository";

function rfqReference(id: string) {
  return `AO-${id.replace(/-/g, "").slice(0, 12).toUpperCase()}`;
}

export function materialRfqFilename(id: string) {
  return `${rfqReference(id)}.pdf`;
}

async function renderMaterialRfqPdf(rfq: MaterialRfq) {
  const reference = rfqReference(rfq.id);
  const title = `Appel d’offres matière ${reference}`;
  const issuer = await readIssuerParty({ at: rfq.createdAt.slice(0, 10) });
  const issuerName = pickMention(issuer, "raison_sociale", "company_name", "name");
  return renderCerpDocument({
    module: "commerce",
    documentType: "Appel d’offres matière",
    name: rfq.title,
    code: reference,
    status: "DEMANDE DE PRIX",
    branding: issuerName ? { name: issuerName } : null,
    generatedAt: formatDateFR(rfq.createdAt),
    legalIdentity: issuerIdentityLine(issuer),
    title,
    subject: "Demande de prix et de délai par section matière",
    creationDate: new Date(rfq.createdAt),
  }, ctx => {
    ctx.legalStrip([{ label: "Devise demandée", value: rfq.currency },
      { label: "Date de consultation", value: formatDateFR(rfq.createdAt) }]);
    ctx.notesSection("Réponse attendue", "Merci d’indiquer pour chaque quantité votre prix unitaire HT, le délai en jours et votre référence article. Indiquez la durée de validité de votre offre.");
    ctx.section("Matières à chiffrer");
    ctx.linesTable({
      columns: [
        { key: "section", label: "Section et spécification", flex: 2.8 },
        { key: "tiers", label: "Quantités à chiffrer", flex: 1.6 },
        { key: "due", label: "Besoin le", flex: 0.9 },
      ],
      rows: rfq.lines.map(line => ({
        cells: {
          section: `${line.section} · ${line.designation}`,
          tiers: line.tiers.map(tier => `${quantity(tier.quantity)} ${line.unit}`).join("\n"),
          due: formatDateFR(line.due),
        },
        meta: [line.sourceBarLengthMm ? `Longueur de barre : ${quantity(line.sourceBarLengthMm)} mm` : null, ...line.requirements]
          .filter(Boolean).join(" · ") || null,
      })),
      emptyLabel: "Aucune ligne.",
    });
  });
}

export async function materialRfqPdf(id: string) {
  return (await readFrozenMaterialRfqPdf(id)) ?? renderMaterialRfqPdf(await readMaterialRfq(id));
}

function rfqDispatchFailure(result: Awaited<ReturnType<typeof sendTransactionalEmail>> | undefined) {
  const code = result && "error" in result ? /^Resend API error \((\d+)\)/.exec(result.error)?.[1] : undefined;
  if (code === "401" || code === "403") return "La messagerie refuse l’expéditeur. Vérifiez le compte et le domaine d’envoi.";
  if (code === "429") return "La messagerie limite temporairement les envois. Patientez puis relancez.";
  if (code === "422") return "La messagerie a refusé le message. Vérifiez le destinataire et la pièce jointe.";
  return "La messagerie n’a pas confirmé l’envoi. Une relance vérifie le même envoi, sans changer de destinataire.";
}

export async function sendMaterialRfq(id: string, audit: AuditContext) {
  const { pdf, supplierIds } = await prepareMaterialRfqDispatch(id, await materialRfqPdf(id), audit);
  const reference = rfqReference(id);
  const subject = `Demande de prix et de délai matière · ${reference}`;
  const content = "Bonjour,\n\nVous trouverez en pièce jointe notre demande de prix pour les matières et quantités indiquées. Merci de préciser pour chaque palier le prix unitaire HT, le délai proposé en jours et votre référence.\n\nCordialement,\nLe service achats";
  const html = "<p>Bonjour,</p><p>Vous trouverez en pièce jointe notre demande de prix pour les matières et quantités indiquées. Merci de préciser pour chaque palier le prix unitaire HT, le délai proposé en jours et votre référence.</p><p>Cordialement,<br>Le service achats</p>";
  for (const supplierId of supplierIds) {
    const claim = await claimMaterialRfqDispatch(id, supplierId, audit);
    if (!claim) continue;
    const result = await sendTransactionalEmail({
      to: [claim.recipient],
      testSenderEmail: claim.mode === "test" ? claim.recipient : undefined,
      subject,
      text: content,
      html,
      timeoutMs: 12000,
      idempotencyKey: `material-rfq-${id}-${supplierId}`,
      attachments: [{ filename: materialRfqFilename(id), content: pdf, contentType: "application/pdf" }],
    }).catch(() => undefined);
    await finishMaterialRfqDispatch(id, supplierId, claim.claimId, result?.ok && result.id
      ? { status: "SENT", providerId: result.id }
      : result && "skipped" in result
        ? { status: "FAILED", issue: "La messagerie commerciale n’est pas configurée.", transportSkipped: true }
        : { status: "FAILED", issue: rfqDispatchFailure(result) }, audit);
  }
  return readMaterialRfq(id);
}
