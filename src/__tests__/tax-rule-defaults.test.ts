import { readFileSync } from 'fs'
import { join } from 'path'
import { applyTaxRuleDefaults } from '@modules/sync/tax-rule-defaults'

/**
 * TRIB.E2.P1 — padrão de preenchimento (desenho §4). Função pura, sem banco.
 */
const icms = { cstNr: null, csosn: '102' }

describe('applyTaxRuleDefaults', () => {
  it('simples sem pisCofins: completa P e C com CST 07 sem alíquota', () => {
    const r = applyTaxRuleDefaults('simples', { icms })
    expect(r.pieces.pisCofins).toEqual([
      { kind: 'P', cst: '07', aliq: null },
      { kind: 'C', cst: '07', aliq: null },
    ])
    expect(r.applied).toEqual(['pisCofins.P', 'pisCofins.C'])
    expect(r.pieces.icms).toBe(icms)
  })

  it('simples com lista vazia ou nula também completa', () => {
    expect(applyTaxRuleDefaults('simples', { pisCofins: [] }).applied).toEqual(['pisCofins.P', 'pisCofins.C'])
    expect(applyTaxRuleDefaults('simples', { pisCofins: null }).applied).toEqual(['pisCofins.P', 'pisCofins.C'])
  })

  it('peças vindas da origem (CST 01) saem iguais e a lista é vazia', () => {
    const pisCofins = [
      { kind: 'P' as const, cst: '01', aliq: 0.65 },
      { kind: 'C' as const, cst: '01', aliq: 3 },
    ]
    const input = { icms, pisCofins }
    const r = applyTaxRuleDefaults('simples', input)
    expect(r.pieces).toBe(input)
    expect(r.pieces.pisCofins).toEqual(pisCofins)
    expect(r.applied).toEqual([])
  })

  it('só completa o que falta: P vindo da origem fica, C é completada', () => {
    const r = applyTaxRuleDefaults('simples', { pisCofins: [{ kind: 'P', cst: '01', aliq: 0.65 }] })
    expect(r.pieces.pisCofins).toEqual([
      { kind: 'P', cst: '01', aliq: 0.65 },
      { kind: 'C', cst: '07', aliq: null },
    ])
    expect(r.applied).toEqual(['pisCofins.C'])
  })

  it('não altera o objeto recebido', () => {
    const input = { icms }
    applyTaxRuleDefaults('simples', input)
    expect(input).toEqual({ icms })
  })

  it.each([['normal' as const], [null]])('regime %s não preenche nada', group => {
    const input = { icms }
    const r = applyTaxRuleDefaults(group, input)
    expect(r.pieces).toBe(input)
    expect(r.pieces.pisCofins).toBeUndefined()
    expect(r.applied).toEqual([])
  })

  it('o módulo cita a RF-NFE-95', () => {
    const src = readFileSync(join(__dirname, '..', 'modules', 'sync', 'tax-rule-defaults.ts'), 'utf8')
    expect(src).toContain('RF-NFE-95')
  })
})
