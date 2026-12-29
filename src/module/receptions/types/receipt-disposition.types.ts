/** Physical receipt remainder which has not been accepted into stock. */
export type ReceiptDispositionContext = {
  receiptLineId: string;
  unit: string;
  remainingQty: number;
  reconciliationRequired: boolean;
};

export type SubcontractReceiptOrigin = {
  receiptId: string;
  remainingQty?: number;
  receiptLineId: string;
  lineNumber: number;
  receiptNumber: string;
  originId: string;
  issueId: string;
  issueLotCode: string;
  returnLotCode: string;
  originQty: number;
  isolatedQty: number;
  unit: string;
  issueSequence: number;
};
