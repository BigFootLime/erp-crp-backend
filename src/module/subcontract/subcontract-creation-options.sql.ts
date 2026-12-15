// Shared by the suggestion and the insert. A draft archive can share its GED
// document ID with the sent version. Match the current applicable version,
// its own freeze and the order line rather than a title or a filename.
export const issueOfficialEvidenceSql = `
  SELECT doc.id, cf.code||' · version '||f.version::text AS label
    FROM public.commande_fournisseur_document f
    JOIN public.authoritative_pdf_archives a
      ON a.entity_type='commande-fournisseur' AND a.entity_id=f.commande_id::text
      AND a.document_kind='SUPPLIER_PURCHASE_ORDER' AND a.archived_at IS NOT NULL
      AND a.source_snapshot->'frozen_document'->>'id'=f.id::text
      AND a.source_snapshot->'frozen_document'->>'version'=f.version::text
    JOIN public.ged_documents doc ON doc.id=a.ged_document_id
      AND doc.current_version_id=a.ged_version_id AND doc.archived_at IS NULL
    JOIN public.ged_document_versions dv ON dv.document_id=doc.id
      AND dv.id=a.ged_version_id AND dv.status='APPLICABLE'
    JOIN public.ged_blobs b ON b.id=dv.blob_id AND b.sha256=a.pdf_sha256
    JOIN public.articles article ON article.id=l.article_id
   WHERE f.commande_id=cf.id AND f.version=cf.version_document
     AND f.payload->>'code'=cf.code AND f.payload->>'statut'='APPROUVEE'
     AND f.payload->'fournisseur'->>'id'=cf.fournisseur_id::text
     AND a.source_snapshot->>'status'='APPROUVEE' AND a.source_snapshot->>'code'=cf.code
     AND EXISTS (SELECT 1 FROM public.ged_document_links link WHERE link.document_id=doc.id
       AND link.entity_type='COMMANDE_FOURNISSEUR' AND link.entity_id=cf.id::text AND link.link_role='AUTHORITATIVE_PDF')
     AND NOT EXISTS (SELECT 1 FROM public.ged_document_links other WHERE other.document_id=doc.id
       AND (other.entity_type<>'COMMANDE_FOURNISSEUR' OR other.entity_id<>cf.id::text))
     AND EXISTS (SELECT 1 FROM jsonb_array_elements(f.payload->'lignes') saved
       WHERE saved->>'position'=l.position::text AND saved->>'type'='SOUS_TRAITANCE'
         AND saved->>'article_code'=article.code AND saved->>'designation'=l.designation
         AND saved->>'unite'=l.unite AND saved->'quantite'=to_jsonb(l.quantite))
     AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(a.source_snapshot->'subcontract_services') service
       WHERE service->>'position'=l.position::text AND service->>'lineId' IS DISTINCT FROM l.id::text)
   ORDER BY a.document_version DESC LIMIT 1
`;

export const issueLineOptionsSql = `
  SELECT l.id::text,l.of_id::int AS "ofId",cf.code||' · '||l.designation AS label,l.unite AS unit,
    GREATEST(0,l.quantite-COALESCE(l.qty_annulee,0))::float8 AS quantity,p.id::text AS "packageId",
    COALESCE(p.billing_mode,'PER_PIECE') AS "billingMode",
    CASE WHEN l.quantite=1 AND op.id IS NOT NULL AND COALESCE(p.billing_mode,'PER_PIECE')='PER_PIECE'
         THEN public.subcontract_flat_fee_limit(l.id,op.id)::float8 ELSE 0 END AS "flatFeeMaxQty",
    op.id::text AS "operationId", doc.id::text AS "evidenceDocumentId", doc.label AS "evidenceLabel"
  FROM public.commande_fournisseur_ligne l JOIN public.commande_fournisseur cf ON cf.id=l.commande_id
  LEFT JOIN public.subcontract_work_packages p ON p.supplier_order_line_id=l.id
  LEFT JOIN public.subcontract_purchase_origins src ON src.line_id=l.id AND src.of_id=l.of_id
    AND src.preparation_snapshot->>'materialProvider' IS DISTINCT FROM 'SUPPLIER'
  LEFT JOIN public.of_operations op ON op.id=src.operation_id AND op.of_id=l.of_id AND op.status::text<>'CANCELLED'
    AND (op.revision_id IS NULL OR EXISTS (SELECT 1 FROM public.of_revisions rev WHERE rev.id=op.revision_id AND rev.statut='ACTIVE'))
    AND EXISTS (SELECT 1 FROM public.pieces_techniques_operations phase WHERE phase.id=op.source_piece_operation_id AND phase.type_operation='SOUS_TRAITANCE')
  LEFT JOIN LATERAL (${issueOfficialEvidenceSql}) doc ON op.id IS NOT NULL
  WHERE l.type='SOUS_TRAITANCE' AND l.statut_ligne='ACTIVE' AND cf.statut IN('ENVOYEE','ACCUSE_RECU','PARTIELLEMENT_RECUE')
    AND ($1::bigint IS NULL OR l.of_id=$1)
    AND ($2::uuid IS NULL OR l.commande_id=(SELECT commande_id FROM public.commande_fournisseur_ligne WHERE id=$2::uuid))
    AND ($1::bigint IS NOT NULL OR $2::uuid IS NOT NULL)
  ORDER BY cf.code,l.position,l.id`;
