import { traceabilitySchema } from '../../stock/validators/traceability'
import { z } from 'zod';
import { receivedMaterialBarsSchema } from '../../stock/validators/material-bars.validators';
const date=z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const expectedReceiptsQuerySchema=z.object({q:z.string().trim().max(200).optional(),orderId:z.string().guid().optional(),orderCode:z.string().trim().max(100).optional(),supplierId:z.string().guid().optional(),supplierName:z.string().trim().max(150).optional(),category:z.string().trim().max(60).optional(),ofId:z.coerce.number().int().positive().optional(),ofNumber:z.string().trim().max(100).optional(),dateFrom:date.optional(),dateTo:date.optional(),partial:z.enum(['true','false']).optional(),page:z.coerce.number().int().positive().default(1),pageSize:z.coerce.number().int().min(1).max(100).default(30)});
export const prepareGroupedReceiptSchema=z.object({idempotencyKey:z.string().guid(),supplierId:z.string().guid(),reference:z.string().trim().min(1).max(120),date}).strict();
export const RECEIPT_EVIDENCE_POLICY = 'line-certificate-v1';
const quantity=z.number().positive().max(999999999).refine(v=>Math.abs(v*1000-Math.round(v*1000))<0.000001,'Trois décimales maximum.');
const destination=z.object({magasinId:z.string().guid(),emplacementId:z.number().int().positive()});
export const confirmGroupedReceiptSchema=z.object({idempotencyKey:z.string().guid(),
  evidencePolicy:z.literal(RECEIPT_EVIDENCE_POLICY).optional(),
  lines:z.array(z.object({lineId:z.string().guid(),expectedVersion:z.string().min(1),quantity,isolateQuantity:z.number().int().positive().max(999999999).optional(),destination:destination.nullable(),supplierLotCode:z.string().trim().max(120).nullable(),traceability:traceabilitySchema.optional(),
    materialBars:receivedMaterialBarsSchema.optional(),
    packs:z.array(z.object({quantity,supplierLotCode:z.string().trim().max(120).nullable(),traceability:traceabilitySchema.optional(),materialBars:receivedMaterialBarsSchema.optional()}).strict()).max(200).default([]),overReceiptReason:z.string().trim().max(1000).nullable()
  }).strict()).min(1).max(100)
}).strict().superRefine((body,ctx)=>{
  if(new Set(body.lines.map(l=>l.lineId)).size!==body.lines.length)ctx.addIssue({code:'custom',path:['lines'],message:'Une ligne de commande ne peut être sélectionnée deux fois.'});
  body.lines.forEach((l,index)=>{if(l.packs.length&&Math.abs(l.packs.reduce((sum,p)=>sum+p.quantity,0)-l.quantity)>0.000001)ctx.addIssue({code:'custom',path:['lines',index,'packs'],message:'Le total des conditionnements doit correspondre à la quantité livrée.'});});
  body.lines.forEach((line,index)=>{if(line.packs.length&&line.materialBars)ctx.addIssue({code:'custom',path:['lines',index,'materialBars'],message:'Décrivez les barres sur chaque lot fournisseur, pas sur la ligne globale.'});});
});
export type ExpectedReceiptsQuery=z.infer<typeof expectedReceiptsQuerySchema>;
export type PrepareGroupedReceipt=z.infer<typeof prepareGroupedReceiptSchema>;
export type ConfirmGroupedReceipt=z.infer<typeof confirmGroupedReceiptSchema>;
