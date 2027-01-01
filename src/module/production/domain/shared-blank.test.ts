import { describe, expect, it } from "vitest"
import { assertCommonClosure, assertCommonCycles, sharedBlankYield, sharedCapacity } from "./shared-blank"
import { machiningGroupPairSchema } from "../validators/machining-group.validators"

describe("Two production orders from the same physical blanks", () => {
  it("n’autorise qu’un cycle commun pour les nouveaux bruts partagés", () => {
    const pair = { base_of_id: 1, additional_of_id: 2 }
    expect(machiningGroupPairSchema.safeParse({ ...pair, mode: "SHARED_CYCLE" }).success).toBe(true)
    expect(machiningGroupPairSchema.safeParse({ ...pair, mode: "SEPARATE_RUNS" }).success).toBe(false)
  })
  it.each([100, 200, 300, 600])("shares one cut across two orders of %d", quantity => {
    const rule = sharedBlankYield(quantity, quantity, 2)
    expect(rule).toEqual({ blanks: quantity / 2, base_per_blank: 2, additional_per_blank: 2 })
    expect(sharedCapacity(rule, rule.blanks, 0)).toBe(0)
    expect(sharedCapacity(rule, rule.blanks, 25)).toBe(50)
    expect(sharedCapacity(rule, 24, 25)).toBe(48)
    expect(sharedCapacity(rule, 800, 900)).toBe(quantity)
    expect(() => assertCommonCycles(rule, quantity, quantity)).not.toThrow()
    expect(() => assertCommonCycles(rule, quantity + 2, quantity + 2)).toThrow()
  })

  it("counts scrap in each reference and accepts different repeatable yields", () => {
    const rule = sharedBlankYield(300, 450, 2)
    expect(rule).toEqual({ blanks: 150, base_per_blank: 2, additional_per_blank: 3 })
    expect(sharedCapacity(rule, 25, 25)).toBe(75)
    expect(() => assertCommonCycles(rule, 49 + 1, 75)).not.toThrow()
    expect(() => assertCommonCycles(rule, 49, 75)).toThrow()
    expect(() => assertCommonCycles(rule, 50, 76)).toThrow()
    expect(() => assertCommonCycles(rule, 1, 1.5)).toThrow()
  })

  it.each([[301, 300, 2], [300, 299, 2], [0, 0, 2], [300, -300, 1], [300, 300, 0],
    [NaN, 300, 2], [300, 300, 1.5], [300, 300.1, 2]])("rejects fractional outputs for %d + %d at %d per blank", (base, second, qty) => {
    expect(() => sharedBlankYield(base, second, qty)).toThrow()
  })

  it("allows partial declarations but keeps the common clock open until the last transfer", () => {
    const rule = sharedBlankYield(200, 100, 2)
    const cycles = assertCommonCycles(rule, 50, 25)
    const partial = { source_done: false, source_good: 25, released: 25 }
    expect(cycles).toBe(25)
    expect(() => assertCommonClosure(rule.blanks, cycles, partial)).toThrow(/partiel/)
    expect(() => assertCommonClosure(rule.blanks, cycles, null)).toThrow()
    expect(() => assertCommonClosure(rule.blanks, cycles, { ...partial, source_done: true, source_good: 30 })).toThrow()
    expect(() => assertCommonClosure(rule.blanks, cycles, { ...partial, source_done: true })).not.toThrow()
    expect(() => assertCommonClosure(rule.blanks, 100, null)).not.toThrow()
    expect(() => assertCommonClosure(rule.blanks, 0, { source_done: true, source_good: 0, released: 0 })).toThrow()
  })

  it("gives no capacity for invalid or fractional transfers", () => {
    const rule = sharedBlankYield(300, 300, 2)
    for (const bad of [NaN, Infinity, -1, 1.5]) {
      expect(sharedCapacity(rule, bad, 20)).toBe(0)
      expect(sharedCapacity(rule, 20, bad)).toBe(0)
    }
    expect(() => assertCommonCycles(rule, 1, 1)).toThrow()
    expect(() => assertCommonCycles(rule, -2, -2)).toThrow()
  })
})
