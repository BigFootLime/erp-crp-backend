import { pdfPageTexts as drawnPages } from "../../../__tests__/helpers/pdf-text";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  sendEmail: vi.fn(),
  authorizeGeneration: vi.fn(),
  abortClaim: vi.fn(),
  claimSend: vi.fn(),
  finalizeSend: vi.fn(),
  markFailed: vi.fn(),
  readArchived: vi.fn(),
  findArchive: vi.fn(),
  findRevisionReplay: vi.fn(),
  listArDrafts: vi.fn(),
  resolveOfficialArchive: vi.fn(),
  generationEnvelope: vi.fn(),
  readGeneralTerms: vi.fn().mockResolvedValue(null),
  connect: vi.fn(),
  loadGeneration: vi.fn(),
  createDraft: vi.fn(),
  issuer: vi.fn(),
  suggestions: vi.fn(),
}));

vi.mock("node:fs/promises", () => ({
  default: { readFile: mocks.readFile },
}));

vi.mock("../../../config/database", () => ({
  default: { connect: mocks.connect },
}));
vi.mock("../../../shared/realtime/realtime.service", () => ({
  emitAppNotificationCreated: vi.fn(),
  emitEntityChanged: vi.fn(),
}));
vi.mock("../../../shared/email/resend.service", () => ({
  sendTransactionalEmail: mocks.sendEmail,
}));
vi.mock("../../../shared/commercial-terms/commercial-terms.service", () => ({ readArchivedGeneralTerms: mocks.readGeneralTerms }));
vi.mock("../../../shared/documents/issuer-identity.repository", () => ({
  readIssuerParty: mocks.issuer,
}));
vi.mock("../../../shared/authoritative-documents/authoritative-document.service", () => ({
  getOfficialDocumentGenerationEnvelope: mocks.generationEnvelope,
  getOfficialPdfDto: vi.fn(),
  readOfficialPdfBytes: mocks.readArchived,
  recordOfficialPdfPrintIntent: vi.fn(),
  officialDocumentGenerationEnvelope: vi.fn(),
}));
vi.mock("../repository/commande-ar.repository", () => ({
  repoReadActiveArSenderEmail: vi.fn().mockResolvedValue("sender@example.test"),
  buildCommandeArRecipientSuggestions: mocks.suggestions,
  repoAbortCommandeArSendClaim: mocks.abortClaim,
  repoAuthorizeCommandeArGeneration: mocks.authorizeGeneration,
  repoClaimCommandeArSend: mocks.claimSend,
  repoCreateCommandeArDraft: mocks.createDraft,
  repoFinalizeCommandeArSend: mocks.finalizeSend,
  repoFindCommandeArOfficialArchiveId: mocks.findArchive,
  repoListCommandeArDrafts: mocks.listArDrafts,
  repoFindCommandeArRevisionReplay: mocks.findRevisionReplay,
  repoResolveCommandeArOfficialArchive: mocks.resolveOfficialArchive,
  repoGetCommandeArDraft: vi.fn(),
  repoLoadCommandeArGenerationData: mocks.loadGeneration,
  repoMarkCommandeArFailed: mocks.markFailed,
}));

import { buildCommandeArPdfBuffer, renderCommandeArOfficialPdf, svcCreateCommandeArOfficial, svcGenerateCommandeAr, svcListCommandeArVersions, svcSendCommandeAr, svcSendCommandeArOfficial } from "./commande-ar.service";
import { buildCommandeArContentSnapshot } from "../domain/commande-ar-fingerprint";
import { sendAcknowledgementSchema, sendCommandeArSchema } from "../validators/commande-ar.validators";
import type { AuthoritativePdfArchiveRecord } from "../../../shared/authoritative-documents/authoritative-document.types";



const ISSUER = {
  company_name: "CROIX ROUSSE PRECISION",
  legal_form: "SARL",
  share_capital: "21000.00",
  share_capital_currency: "EUR",
  rcs_city: "Bourg-en-Bresse",
  rcs_number: "380 569 012",
  siret: "380 569 012 00020",
  vat_number: "FR73 380 569 012",
  late_penalty_rate: "12.500",
  late_penalty_basis: "ANNUEL",
  recovery_indemnity: "40.00",
  early_discount_rate: "1.500",
  early_discount_basis: "MENSUEL",
  vat_on_receipts: true,
  retention_of_title: "Propriété réservée jusqu'au paiement intégral.",
  legal_mentions_version: 1,
};

const SEND_BODY = {
  ar_id: "11111111-1111-4111-8111-111111111111",
  recipient_emails: ["new-request@example.test"],
  recipient_contact_ids: [],
  email_body: "Bonjour Client,\n\nVeuillez trouver ci-joint votre accusé de réception relu.",
};

const ARCHIVED_PDF = Buffer.from("pdf");

const GENERATED_DRAFT = {
  ar_id: SEND_BODY.ar_id,
  commande_id: 123,
  document_id: "22222222-2222-4222-8222-222222222222",
  document_name: "AR-123.pdf",
  reference: "AR-00000123-v1",
  series_number: 123,
  version_number: 1,
  subject: "AR commande 123",
  body_text: null,
  generated_at: "2026-08-04T08:00:00.000Z",
  generated_by: 7,
  status: "GENERATED" as const,
  sent_at: null,
  recipient_emails: [],
  email_provider_id: null,
  content_fingerprint: "a".repeat(64),
  content_snapshot: {
    schema_version: 1,
    header: { numero: "CMD-123", customer_reference: "PO-123" },
    lines: [],
    allocations: [],
  },
  pdf_sha256: createHash("sha256").update(ARCHIVED_PDF).digest("hex"),
  send_idempotency_key: "commande-ar:test",
  send_payload_fingerprint: null,
  preview_path: "/commandes/123/documents/22222222-2222-4222-8222-222222222222/file",
};

describe("Reprise des accusés de réception", () => {
  it.each(["GENERATED", "FAILED", "SENT", "SENDING", "OBSOLETE"])("ne joint que les archives des AR actuels à expédier (%s)", async status => {
    const data = {
      header: { numero: "CMD-123", customer_reference: "PO-123", statut: "EN_PRODUCTION", total_ht: 120, total_ttc: 144 },
      lines: [{ designation: "Bague", quantite: 1, delai_client: "2027-01-18" }], contacts: [], general_terms: null,
    };
    const token = "d".repeat(64);
    const snapshot = buildCommandeArContentSnapshot(data as unknown as Parameters<typeof buildCommandeArContentSnapshot>[0]);
    mocks.listArDrafts.mockResolvedValueOnce([{
      ...GENERATED_DRAFT, status: status === "OBSOLETE" ? "GENERATED" : status,
      content_snapshot: {
        ...snapshot, ar_promise_revision: { kind: "DELIVERY_PROMISE_REVISION", previous_ar_id: "first", token,
          roots: [{ id: "p", version: "2", revision_event_id: "event" }] },
      },
    }]);
    mocks.loadGeneration.mockResolvedValueOnce(status === "OBSOLETE" ? { ...data, lines: [{ ...data.lines[0], delai_client: "2027-01-19" }] } : data);
    mocks.suggestions.mockReturnValue([]);
    mocks.findArchive.mockClear().mockResolvedValue("archived-id");
    const result = await svcListCommandeArVersions({ commande_id: 123, user_id: 7, user_role: "secretariat" });
    if (status === "GENERATED" || status === "FAILED") {
      expect(mocks.findArchive).toHaveBeenCalledWith(123, GENERATED_DRAFT.ar_id, true);
      expect(result.current?.revision_archive).toEqual({ archive_id: "archived-id", revision_token: token });
    } else {
      expect(result.current?.revision_archive).toBeUndefined();
      expect(mocks.findArchive).not.toHaveBeenCalled();
    }
  });
});

describe("new AR customer notes and immutable archived snapshots", () => {
  const raw = "Note publique.\n\n[Commande operations]\nPriorite: CRITIQUE\nContraintes client: Certificat matière obligatoire.\nLivraison au quai 2.\n[/Commande operations]";

  it("freezes and renders the same public projection while keeping the raw fingerprint source", async () => {
    const client = { release: vi.fn() };
    const data = {
      header: { numero: "CMD-42", customer_reference: "CLIENT-42", client_company_name: "Client recette",
        date_commande: "2026-10-10", statut: "AR_PRET", total_ht: 120, total_ttc: 144, commentaire: raw },
      lines: [
        { designation: "Axe de recette", code_piece: "RF-AXE", quantite: 1, unite: "pce", prix_unitaire_ht: 40, taux_tva: 20, total_ttc: 48, delai_client: "2026-03-29" },
        { designation: "Bague de recette", code_piece: "RF-BAGUE", quantite: 1, unite: "pce", prix_unitaire_ht: 40, taux_tva: 20, total_ttc: 48, delai_client: "2026-11-01" },
        { designation: "Pièce sans date confirmée", code_piece: "RF-ATTENTE", quantite: 1, unite: "pce", prix_unitaire_ht: 40, taux_tva: 20, total_ttc: 48, delai_client: null },
      ], contacts: [], general_terms: null,
    };
    mocks.connect.mockResolvedValue(client);
    mocks.loadGeneration.mockResolvedValue(data);
    mocks.suggestions.mockReturnValue([]);
    mocks.issuer.mockResolvedValue(ISSUER);
    mocks.createDraft.mockResolvedValue({ ...GENERATED_DRAFT, preview_path: "/commandes/42/documents/fixture/file" });
    await svcGenerateCommandeAr({ commande_id: 42, user_id: 7, user_role: "secretariat" });
    const input = mocks.createDraft.mock.calls.at(-1)![0];
    expect(input.official_source_snapshot.public_comment).toBe("Note publique.\n\nExigences client :\nCertificat matière obligatoire.\nLivraison au quai 2.");
    expect(JSON.stringify(input.content_snapshot)).toContain("Priorite: CRITIQUE");
    expect(data.header.commentaire).toBe(raw);
    expect(input.official_source_snapshot.lines.map((line: { delai_client: string | null }) => line.delai_client)).toEqual(["2026-03-29", "2026-11-01", null]);
    const bytes = await input.pdf_factory({ reference: "AR-00000042-v2", version_number: 2 });
    const text = drawnPages(bytes).join("\n");
    expect(text).not.toContain("AR_PRET");
    expect(text).toContain("AR prêt");
    expect(input.official_source_snapshot).toMatchObject({status: "AR_PRET", status_label: "AR prêt"});
    expect(text).toContain("Note publique.");
    expect(text).toContain("Exigences client");
    expect(text).toContain("Certificat matière obligatoire.");
    expect(text).toContain("Livraison au quai 2.");
    expect(text).not.toContain("Commande operations");
    expect(text).not.toContain("Priorite:");
    expect(text).toContain("Délai de livraison : 29/03/2026");
    expect(text).toContain("Délai de livraison : 01/11/2026");
    expect(text).toContain("Délai de livraison : à confirmer");
    expect(client.release).toHaveBeenCalledOnce();
  });

  it("does not reinterpret public_comment in a previously frozen archive", async () => {
    const archive: AuthoritativePdfArchiveRecord = {
      id: "fixture-archive", entityType: "COMMANDE_CLIENT", entityId: "42",
      documentKind: "CUSTOMER_ORDER_ACKNOWLEDGEMENT", documentVersion: 1,
      renderVersion: "customer-ar-pdf-v1", idempotencyKey: "fixture-archive-v1",
      title: "AR-00000042-v1", originalName: "AR-00000042-v1.pdf", sourceRevision: "fixture-old-source",
      actorUserId: 7, createdAt: "2026-10-09T08:00:00.000Z", snapshotSha256: "a".repeat(64),
      exactPdfSha256: null, exactPdfSizeBytes: null, pdfSha256: null, pdfSizeBytes: null,
      gedDocumentId: null, gedVersionId: null, archivedAt: null,
      sourceSnapshot: { type: "CUSTOMER_ORDER_ACKNOWLEDGEMENT", acknowledgement_number: "AR-00000042-v1",
        order_number: "CLIENT-42", issuer: ISSUER, status: "AR_PRET", date_commande: "2026-10-09",
        lines: [{ designation: "Pièce archive historique", code_piece: "RF-OLD", quantite: "2", unite: "pce", prix_unitaire_ht: "40", taux_tva: "20", total_ttc: "96" }],
        total_ht: "80", total_ttc: "96", public_comment: raw },
    };
    const bytes = await renderCommandeArOfficialPdf({ archive });
    const text = drawnPages(bytes).join("\n");
    expect(text).toContain("AR_PRET");
    expect(text).toContain("[Commande operations]");
    expect(text).toContain("Priorite: CRITIQUE");
    expect(archive.sourceSnapshot.public_comment).toBe(raw);
    expect(text).not.toContain("Délai de livraison");
    const splitArchive = structuredClone(archive);
    const snapshot = splitArchive.sourceSnapshot as { lines: { promise_schedule?: { due_date: string; quantity: string }[] }[] };
    snapshot.lines[0].promise_schedule = [
      { due_date: "2026-11-05", quantity: "1" },
      { due_date: "2026-11-12", quantity: "1" },
    ];
    const splitText = drawnPages(await renderCommandeArOfficialPdf({ archive: splitArchive })).join("\n");
    expect(splitText).toContain("05/11/2026");
    expect(splitText).toContain("12/11/2026");
  });
});

describe("envoi AR claimé avant effet externe", () => {
  it.each([
    [403, "COMMAND_CHECKPOINT_FORBIDDEN"],
    [409, "COMMAND_AR_SEND_NOT_ALLOWED"],
    [409, "COMMAND_AR_STATUS_INVALID"],
  ])("does not call the email provider when the atomic claim rejects (%s %s)", async (status, code) => {
    mocks.claimSend.mockRejectedValueOnce(Object.assign(new Error(code), { status, code }));

    await expect(svcSendCommandeAr({
      commande_id: 123,
      user_id: 7,
      user_role: "Secretaire",
      body: SEND_BODY,
    })).rejects.toMatchObject({ status, code });

    expect(mocks.sendEmail).not.toHaveBeenCalled();
  });

  it("lets only the claimed concurrent request call the provider and returns the persisted SENT replay", async () => {
    const claim = {
      kind: "claimed" as const,
      draft: GENERATED_DRAFT,
      lock_token: "33333333-3333-4333-8333-333333333333",
      idempotency_key: "commande-ar:test",
      contacts: [],
    };
    const persistedReplay = {
      ...GENERATED_DRAFT,
      status: "SENT" as const,
      sent_at: "2026-08-04T08:05:00.000Z",
      recipient_emails: ["persisted@example.test"],
      email_provider_id: "provider-persisted",
    };
    mocks.claimSend
      .mockResolvedValueOnce(claim)
      .mockResolvedValueOnce({
        kind: "already_sent",
        result: {
          ar_id: persistedReplay.ar_id,
          commande_id: persistedReplay.commande_id,
          document_id: persistedReplay.document_id,
          reference: persistedReplay.reference,
          status: "AR_ENVOYE",
          sent_at: persistedReplay.sent_at,
          recipient_emails: persistedReplay.recipient_emails,
          email_provider_id: persistedReplay.email_provider_id,
          already_sent: true,
        },
      });
    mocks.findArchive
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("33333333-3333-4333-8333-333333333333");
    mocks.readArchived.mockResolvedValueOnce({ bytes: ARCHIVED_PDF, filename: "AR-123-officiel.pdf", sha256: createHash("sha256").update(ARCHIVED_PDF).digest("hex") });
    mocks.sendEmail.mockResolvedValueOnce({ ok: true, id: "provider-first" });
    mocks.finalizeSend.mockResolvedValueOnce({
      result: {
        ar_id: SEND_BODY.ar_id,
        commande_id: 123,
        document_id: GENERATED_DRAFT.document_id,
        reference: GENERATED_DRAFT.reference,
        status: "AR_ENVOYE",
        sent_at: "2026-08-04T08:05:00.000Z",
        recipient_emails: SEND_BODY.recipient_emails,
        email_provider_id: "provider-first",
      },
      notifications: [],
    });

    const [first, replay] = await Promise.all([
      svcSendCommandeAr({ commande_id: 123, user_id: 7, user_role: "Secretaire", body: SEND_BODY }),
      svcSendCommandeAr({ commande_id: 123, user_id: 7, user_role: "Secretaire", body: SEND_BODY }),
    ]);

    expect(mocks.sendEmail).toHaveBeenCalledTimes(1);
    expect(mocks.findArchive).toHaveBeenCalledTimes(2);
    expect(mocks.sendEmail).toHaveBeenCalledWith(expect.objectContaining({
      text: SEND_BODY.email_body,
      html: expect.stringContaining("votre accusé de réception relu"),
    }));
    expect(mocks.readArchived).toHaveBeenCalledWith(expect.objectContaining({
      entityType: "commande-client",
      entityId: "123",
      documentKind: "CUSTOMER_ORDER_ACKNOWLEDGEMENT",
      archiveId: "33333333-3333-4333-8333-333333333333",
      eventType: "AUTHORITATIVE_PDF_SENT",
    }));
    expect(mocks.readFile).not.toHaveBeenCalled();
    expect(first.email_provider_id).toBe("provider-first");
    expect(replay).toMatchObject({
      recipient_emails: ["persisted@example.test"],
      email_provider_id: "provider-persisted",
    });
  });
});

describe("accusé de réception — mentions légales", () => {
  it("uses the CERP document footer and repeats legal mentions on every page", async () => {
    const bytes = await buildCommandeArPdfBuffer({
      reference: "AR-00000042-v1",
      orderNumber: "ESSAI 1 GA",
      companyName: "ABB FRANCE",
      dateCommande: "2026-07-20",
      generatedAt: new Date("2026-07-29T10:00:00.000Z"),
      statut: "PLANIFIEE",
      totalHt: 12_000,
      totalTtc: 14_400,
      commentaire: "Merci de vérifier les délais confirmés.",
      clientEmail: "achats@example.test",
      clientPhone: "01 23 45 67 89",
      billAddress: {
        name: "ABB FRANCE",
        street: "Rue de la Commande",
        house_number: "12",
        postal_code: "69000",
        city: "LYON",
        country: "France",
      },
      deliveryAddress: {
        name: "ABB FRANCE — Réception",
        street: "Rue de la Livraison",
        house_number: "4",
        postal_code: "69000",
        city: "LYON",
        country: "France",
      },
      lines: Array.from({ length: 45 }, (_, index) => ({
        designation: `Pièce usinée ${index + 1}`,
        code_piece: `PT-${String(index + 1).padStart(4, "0")}`,
        quantite: 2,
        unite: "pce",
        prix_unitaire_ht: 100,
        taux_tva: 20,
        total_ttc: 240,
      })),
      issuer: ISSUER,
    });

    const pages = drawnPages(bytes);
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.join("\n")).toContain("ESSAI 1 GA");
    for (const page of pages) {
      expect(page).toContain("SIRET 380 569 012 00020");
      expect(page).toContain("Pénalités de retard : 12,5 % l'an");
      expect(page).toContain("Indemnité forfaitaire");
    }
  }, 90_000);
});
describe("AR line delivery dates #1119", () => {
  it("renders frozen per-line dates without consulting the current order or altering the source", async () => {
    const archive: AuthoritativePdfArchiveRecord = {
      id: "fixture-line-dates", entityType: "COMMANDE_CLIENT", entityId: "42",
      documentKind: "CUSTOMER_ORDER_ACKNOWLEDGEMENT", documentVersion: 2,
      renderVersion: "customer-ar-pdf-v1", idempotencyKey: "fixture-line-dates-v2",
      title: "AR-00000042-v2", originalName: "AR-00000042-v2.pdf", sourceRevision: "frozen-source",
      actorUserId: 7, createdAt: "2026-10-10T08:00:00.000Z", snapshotSha256: "a".repeat(64),
      exactPdfSha256: null, exactPdfSizeBytes: null, pdfSha256: null, pdfSizeBytes: null,
      gedDocumentId: null, gedVersionId: null, archivedAt: null,
      sourceSnapshot: {
        type: "CUSTOMER_ORDER_ACKNOWLEDGEMENT", acknowledgement_number: "AR-00000042-v2",
        order_number: "RECETTE-DELIVERY-DATES", issuer: ISSUER, customer_name: "Client recette",
        date_commande: "2026-10-10", total_ht: "120", total_ttc: "144",
        bill_address: { name: "Client recette", city: "LYON", country: "France" },
        delivery_address: { name: "Client recette", city: "LYON", country: "France" },
        lines: [
          { designation: "Axe usiné — première échéance", code_piece: "RF-AXE", quantite: "1", unite: "pce", prix_unitaire_ht: "40", taux_tva: "20", total_ttc: "48", delai_client: "2026-03-29" },
          { designation: "Bague usinée — seconde échéance", code_piece: "RF-BAGUE", quantite: "1", unite: "pce", prix_unitaire_ht: "40", taux_tva: "20", total_ttc: "48", delai_client: "2026-11-01" },
          { designation: "Pièce — délai à confirmer", code_piece: "RF-ATTENTE", quantite: "1", unite: "pce", prix_unitaire_ht: "40", taux_tva: "20", total_ttc: "48", delai_client: null },
        ],
      },
    };
    const original = JSON.stringify(archive.sourceSnapshot);
    const loadCount = mocks.loadGeneration.mock.calls.length;
    const bytes = await renderCommandeArOfficialPdf({ archive });
    const text = drawnPages(bytes).join("\n");
    expect(text).toContain("Délai de livraison : 29/03/2026");
    expect(text).toContain("Délai de livraison : 01/11/2026");
    expect(text).toContain("Délai de livraison : à confirmer");
    expect(mocks.loadGeneration).toHaveBeenCalledTimes(loadCount);
    expect(JSON.stringify(archive.sourceSnapshot)).toBe(original);
    if (process.env.OBS065_RENDER_PROOF_DIR) {
      mkdirSync(process.env.OBS065_RENDER_PROOF_DIR, { recursive: true });
      writeFileSync(path.join(process.env.OBS065_RENDER_PROOF_DIR, "ar-line-dates.pdf"), bytes);
    }
  });
});

describe("document officiel AR révisé", () => {
  const archiveId = "33333333-3333-4333-8333-333333333333";
  const proof = {kind:"DELIVERY_PROMISE_REVISION",token:"f".repeat(64),previous_ar_id:"initial",
    roots:[{id:"root",version:"2",revision_event_id:"event"}]};
  it("returns the generated revision's exact pending archive even when another is last", async () => {
    vi.clearAllMocks();
    mocks.connect.mockResolvedValueOnce({release:vi.fn()});
    mocks.findRevisionReplay.mockResolvedValueOnce({...GENERATED_DRAFT,status:"SENT"});
    mocks.generationEnvelope.mockResolvedValueOnce({state:"ARCHIVED",latest_document:{id:"different-document"}});
    mocks.findArchive.mockResolvedValueOnce(archiveId);
    const result = await svcCreateCommandeArOfficial({
      commande_id:123,user_id:7,user_role:"Secretaire",idempotency_key:"replay-AR-v2",
      source_revision:"order-version",reissue_reason:"Décalage validé",expected_promise_revision:proof.token,
    });
    expect(result).toMatchObject({ar_id:GENERATED_DRAFT.ar_id,archive_id:archiveId});
    expect(mocks.findArchive).toHaveBeenCalledWith(123,GENERATED_DRAFT.ar_id,true);
    expect(mocks.createDraft).not.toHaveBeenCalled();
  });

  it.each([false,true])("accepts the authenticated Test recipient and preserves idempotency (revised=%s)", async (revised) => {
    vi.clearAllMocks();
    vi.stubEnv("CERP_EMAIL_TEST_MODE","test");
    vi.stubEnv("CERP_E2E_ISOLATED","");
    try {
      const body = {recipient_emails:[],idempotency_key:"claim-AR-test"};
      const input = revised
        ? sendAcknowledgementSchema.parse({params:{id:"123",documentId:archiveId},body})
        : sendCommandeArSchema.parse({params:{id:"123"},body:{...body,ar_id:GENERATED_DRAFT.ar_id}});
      if (revised) mocks.resolveOfficialArchive.mockResolvedValueOnce(GENERATED_DRAFT.ar_id);
      const draft = revised
        ? {...GENERATED_DRAFT,content_snapshot:{...GENERATED_DRAFT.content_snapshot,ar_promise_revision:proof}}
        : GENERATED_DRAFT;
      mocks.claimSend.mockResolvedValueOnce({
        kind:"claimed",draft,lock_token:"token",idempotency_key:body.idempotency_key,contacts:[],
      });
      mocks.findArchive.mockResolvedValueOnce(archiveId);
      mocks.readArchived.mockResolvedValueOnce({bytes:ARCHIVED_PDF,filename:"AR-00000123-v2.pdf"});
      mocks.sendEmail.mockResolvedValueOnce({ok:true,id:"provider-isolated"});
      mocks.finalizeSend.mockResolvedValueOnce({result:{ar_id:GENERATED_DRAFT.ar_id},notifications:[]});
      const actor = {commande_id:123,user_id:7,user_role:"Secretaire"};
      if (revised) await svcSendCommandeArOfficial({...actor,archive_id:archiveId,body:input.body});
      else await svcSendCommandeAr({...actor,body:{...input.body,ar_id:GENERATED_DRAFT.ar_id}});
      expect(mocks.claimSend).toHaveBeenCalledWith(expect.objectContaining({
        idempotency_key:body.idempotency_key,recipient_emails:[],
      }));
      expect(mocks.sendEmail).toHaveBeenCalledWith(expect.objectContaining({
        to:["sender@example.test"],subject:expect.stringContaining(revised ? "Accusé de réception révisé" : "Accusé de réception"),
        idempotencyKey:body.idempotency_key,
        attachments:[{filename:"AR-00000123-v2.pdf",content:ARCHIVED_PDF,contentType:"application/pdf"}],
      }));
    } finally { vi.unstubAllEnvs(); }
  });

  it.each([
    {emails:[], code:"COMMANDE_AR_RECIPIENT_REQUIRED"},
    {emails:["test@example.test"], code:"COMMANDE_AR_ISOLATED_RECIPIENT"},
  ])("exige une adresse du collecteur local avant toute prise en charge $code", async ({emails,code}) => {
    vi.clearAllMocks();
    vi.stubEnv("CERP_E2E_ISOLATED","1");
    vi.stubEnv("CERP_E2E_MANAGED_STACK","1");
    vi.stubEnv("CERP_E2E_EMAIL_SINK","1");
    try {
      const request = sendCommandeArSchema.parse({params:{id:"123"},body:{...SEND_BODY,recipient_emails:emails}});
      await expect(svcSendCommandeAr({ commande_id:123,user_id:7,user_role:"Secretaire",body:request.body }))
        .rejects.toMatchObject({status:422,code});
      expect(mocks.claimSend).not.toHaveBeenCalled();
      expect(mocks.sendEmail).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });

  it("rejects the same empty recipient list before any claim in Production mode", async () => {
    vi.clearAllMocks();
    vi.stubEnv("NODE_ENV","production");
    vi.stubEnv("CERP_EMAIL_TEST_MODE","");
    vi.stubEnv("CERP_ENVIRONMENT","production");
    vi.stubEnv("DATABASE_URL","postgresql://fixture@127.0.0.1/cerp_prod");
    try {
      const request = sendCommandeArSchema.parse({
        params:{id:"123"},body:{...SEND_BODY,recipient_emails:[]},
      });
      await expect(svcSendCommandeAr({
        commande_id:123,user_id:7,user_role:"Secretaire",body:request.body,
      })).rejects.toMatchObject({status:422,code:"COMMANDE_AR_RECIPIENT_REQUIRED"});
      expect(mocks.claimSend).not.toHaveBeenCalled();
      expect(mocks.sendEmail).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });
});
