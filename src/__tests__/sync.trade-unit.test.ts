/// <reference types="jest" />
/**
 * GTIN do nível 1 da unidade de venda (setes-sync:PROD.E8.P1; RF-NFE-10; D-PR44 §12 item 3). O `isGtin` é cópia
 * consciente (D13) do setes-api, e o vetor abaixo é cópia literal de setes-api
 * `src/shared/validation/gtin.vector.json` (commit 2171f20) — mudou lá, copia-se aqui.
 */
import { isGtin, gtinIdentity } from '@shared/validation'
import { syncGtin } from '../modules/sync/sync.trade-unit'

const VECTOR = {
  valid: [
    '78912342', '96385074', '036000291452', '7891234567895', '7891000315507', '4006381333931',
    '17891234567892', '10012345678902',
  ],
  invalid: [
    '', '1234567', '123456789', '78912346', '7891234567894', '17891234567893', '789123456789A',
    ' 7891234567895', '7891234567895 ', '7891.23456789', '７８９１２３４５６７８９５', '123456789012345',
    '00000000', '000000000000', '0000000000000', '00000000000000',
  ],
}

describe('isGtin — o vetor do setes-api (2171f20)', () => {
  it.each(VECTOR.valid)('aceita %s', v => expect(isGtin(v)).toBe(true))
  it.each(VECTOR.invalid)('recusa %p', v => expect(isGtin(v)).toBe(false))
  it('identidade GS1: o GTIN-13 e o GTIN-14 com zero à esquerda são o mesmo', () => {
    expect(gtinIdentity('7891234567895')).toBe(gtinIdentity('07891234567895'))
  })
})

describe('syncGtin — codebar da origem como GTIN do nível 1', () => {
  it('válido passa como veio', () => expect(syncGtin('7891234567895')).toBe('7891234567895'))
  it('espaços nas pontas saem (o Firebird manda CHAR com espaço)', () => expect(syncGtin(' 7891234567895 ')).toBe('7891234567895'))
  it('DV errado = sem GTIN', () => expect(syncGtin('7891234567894')).toBeNull())
  it('prefixo 2 com DV certo (balança/uso interno) = sem GTIN', () => {
    expect(isGtin('2000000000008')).toBe(true)
    expect(syncGtin('2000000000008')).toBeNull()
  })
  it.each([undefined, null, '', '   '])('ausente (%p) = sem GTIN', v => expect(syncGtin(v)).toBeNull())
})
