import { HttpError } from '../../../utils/httpError'
import type { ExpectedReceiptLine } from '../repository/expected-receipts.repository'
import type { ConfirmGroupedReceipt } from '../validators/grouped-receipts.validators'

/** Only the quantity attributable to this supplier line can reach custody and quality. */
export function separateUnidentifiedReturn(
  line: Pick<ExpectedReceiptLine, 'treatmentReturn' | 'treatmentCustody' | 'remaining' | 'subcontractBillingMode'>,
  choice: ConfirmGroupedReceipt['lines'][number],
  authorized: boolean,
) {
  if (choice.isolateQuantity === undefined) return choice
  if (!authorized) throw new HttpError(403, 'OVER_RECEIPT_FORBIDDEN', 'Vous ne pouvez pas enregistrer un excédent.')
  const custody = line.treatmentCustody
  if (!line.treatmentReturn || !custody || !Number.isSafeInteger(custody) || custody < 1 ||
      !Number.isSafeInteger(choice.quantity) || choice.quantity - choice.isolateQuantity !== custody ||
      (line.subcontractBillingMode === 'FLAT_FEE' && custody > line.remaining) ||
      choice.packs.length || choice.materialBars?.length || choice.destination ||
      !choice.overReceiptReason || choice.overReceiptReason.trim().length < 3)
    throw new HttpError(409, 'SUBCONTRACT_SURPLUS_INVALID', 'Vérifiez le solde de cet envoi, le surplus isolé et son motif.')
  return { ...choice, quantity: custody }
}
