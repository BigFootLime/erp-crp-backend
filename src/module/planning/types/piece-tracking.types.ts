export type TrackedLine = {
  lineId: number
  orderId: number | null
  number: string | null
  rank: number | null
  clientCode: string | null
  reference: string
  plan: string | null
  index: string | null
  designation: string
  unit: string
  quantity: number
  due: string | null
  nextDate?: string | null
  internal: boolean
  status: string | null
  workOrders: number
  dispatched: number
  match: number | null
  matchedChild?: { reference: string; number: string; quantity: number } | null
}

export type TrackedWork = {
  id: number
  number: string
  parentId: number | null
  reference: string
  plan: string | null
  index: string | null
  designation: string
  quantity: number
  good: number
  consolidated: boolean
  status: string
  validated: boolean
  urgent: boolean
  received: number
}

export type TrackedOperation = {
  id: string
  phase: number
  name: string
  machine: string | null
  stopped: boolean
  transferredBlanks?: number
  issue?: "OUT_OF_SERVICE" | "MAINTENANCE" | "UNAVAILABLE" | "INCIDENT" | "BREAKDOWN" | null
  status: string
  start: string | null
  end: string | null
  good: number
  pending: number
}

export type TrackedMaterial = {
  name: string
  unit: string
  required: number
  consumed: number
  usable: number
  blocked: boolean
  customer: boolean
}

export type TrackedStock = {
  lane: string | null
  location: string | null
  lot: string | null
  lotId: string | null
  quantity: number
  held: boolean
}

export type TrackedDispatch = {
  id: string | null
  number: string | null
  quantity: number
  status: string
}

export type PieceTrackingDetail = {
  line: TrackedLine
  works: TrackedWork[]
  work: TrackedWork | null
  operations: TrackedOperation[]
  material: {
    needs: TrackedMaterial[]
    review: boolean
    shared?: {
      sourceOf: number; sourceNumber: string; peerOf: number; peerNumber: string
      released: number; blanks: number; perBlank: number; valid: boolean; joint: boolean
    }
  } | null
  stock: TrackedStock[]
  shipments: TrackedDispatch[]
  deadlines: { due: string; quantity: number }[]
  checkedAt: string
}

export type PieceTrackingResults = { lines: TrackedLine[]; more: boolean }
