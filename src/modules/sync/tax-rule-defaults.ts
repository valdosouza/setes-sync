/**
 * Padrão de preenchimento da regra de tributação (TRIB.E2.P1, desenho §4).
 *
 * Função PURA e módulo ISOLADO (decisão do Valdo, 2026-11-28: o padrão mora no
 * código do setes-sync; trocar por tabela depois não mexe no endpoint). É o
 * único lugar do setes-sync com CST padrão; nada fiscal fora daqui.
 *
 * Regra de uso: o padrão só completa peça que a origem deixou vazia; nunca
 * sobrescreve o que a origem mandou. A origem informa, o padrão completa.
 *
 * Tabela (por grupo de regime do EMITENTE, o `crtGroup` do setes-api):
 *  - simples: PIS (kind P) e COFINS (kind C) ausentes viram CST 07, sem
 *    alíquota. Regra fiscal RF-NFE-95 (catálogo do fiscal-api): "CST de PIS e
 *    COFINS do item para emitente do Simples Nacional: o legado e o cliente
 *    usam 07", grau N (convenção, não regra escrita). O grupo precisa existir
 *    no item da NF-e (RF-NFE-63, rej. 745 e 748).
 *  - normal ou desconhecido (null): NÃO preenche nada. Não há CST padrão de
 *    PIS/COFINS para o regime normal (sem fonte; decisão em aberto do Valdo).
 *    A regra é gravada sem a peça e fica pendente de faturamento.
 *  - IPI: nenhum padrão. IPI sem CST é tratado no endpoint (grava sem a peça
 *    e registra no logger), não aqui.
 */

export type RegimeGroup = 'simples' | 'normal' | null

export interface PisCofinsPiece {
  kind: 'P' | 'C'
  cst: string
  aliq: number | null
}

export interface DefaultablePieces {
  pisCofins?: PisCofinsPiece[] | null
  [other: string]: unknown
}

export interface DefaultsResult<T extends DefaultablePieces> {
  pieces: T & { pisCofins?: PisCofinsPiece[] | null }
  /** O que o padrão completou, ex.: ['pisCofins.P', 'pisCofins.C']. */
  applied: string[]
}

/** CST de PIS/COFINS do Simples Nacional (RF-NFE-95). */
export const SIMPLES_PIS_COFINS_CST = '07'

const KINDS: PisCofinsPiece['kind'][] = ['P', 'C']

export function applyTaxRuleDefaults<T extends DefaultablePieces>(
  group: RegimeGroup,
  pieces: T & { pisCofins?: PisCofinsPiece[] | null }
): DefaultsResult<T> {
  if (group !== 'simples') return { pieces, applied: [] }

  const received = pieces.pisCofins ?? []
  const missing = KINDS.filter(k => !received.some(p => p.kind === k))
  if (!missing.length) return { pieces, applied: [] }

  const completed: PisCofinsPiece[] = [
    ...received,
    ...missing.map(kind => ({ kind, cst: SIMPLES_PIS_COFINS_CST, aliq: null })),
  ].sort((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind))

  return {
    pieces: { ...pieces, pisCofins: completed },
    applied: missing.map(k => `pisCofins.${k}`),
  }
}
