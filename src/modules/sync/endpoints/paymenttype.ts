import { Router, Request, Response } from 'express'
import { z } from 'zod'
import pool from '@shared/db/connection'
import { syncSuccess, syncError } from '../sync.response'
import { ensureCatalogItem, upsertCatalogLink } from '../sync.catalog'
import { HttpError } from '@shared/errors/http-error'
import logger from '@shared/logger/logger'
import { snFlag } from '@shared/validation'
import { PoolConnection } from 'mysql2/promise'

const router = Router()

/**
 * SETES-SYNC#12 — no REUSO da linha central, completa o código da NF-e só quando
 * ela está vazia (nula ou só espaços); nunca troca um código existente. Corre na
 * transação de quem chama, com a linha já travada pelo dedupe (FOR UPDATE).
 * Se a central já tem OUTRO código, ele fica e o log avisa (o código vale para
 * todos os clientes da mesma descrição: a divergência só se vê aqui).
 */
export async function completeEmptyNfceCode(
  conn: Pick<PoolConnection, 'query'>, id: number, idNfce: string, description: string
): Promise<void> {
  const [result] = await conn.query<any>(
    `UPDATE setes_central.tb_payment_types SET id_nfce = ?, updated_at = NOW()
     WHERE id = ? AND (id_nfce IS NULL OR TRIM(id_nfce) = '')`,
    [idNfce, id]
  )
  if (Number(result?.affectedRows ?? 0) > 0) return

  const [rows] = await conn.query<any[]>(
    'SELECT id_nfce FROM setes_central.tb_payment_types WHERE id = ?', [id])
  const stored = rows[0]?.id_nfce ?? null
  if (stored !== null && String(stored).trim() !== idNfce) {
    logger.warn('Forma de pagamento: o código da NF-e que veio difere do gravado na central — ' +
      'fica o da central (SETES-SYNC#12: um código para todos; acertar pela tela do catálogo)',
      { id, description, stored, received: idNfce })
  }
}

/**
 * Forma de Pagamento — catálogo CENTRAL (D5): dedupe por descrição (D17) em
 * setes_central.tb_payment_types + vínculo tb_institution_has_payment_types
 * no schema do cliente, COM atributos próprios (enable, app_mobile, tef...).
 * Id local do Firebird é DESCARTADO (MAPA_INDEXACAO). id_nfce entra na
 * CRIAÇÃO da linha central e, no REUSO, só COMPLETA a central vazia — um
 * código que já existe nunca é trocado (SETES-SYNC#12, "Um para todos": o
 * código é um só para todos os clientes da mesma descrição); código diferente
 * do gravado fica o da central, com aviso no log.
 * Atributo AUSENTE no payload não entra no upsert do vínculo — configuração
 * já feita pelo cliente na web não é clobberada. Soft delete (D2):
 * deleted='S' desabilita o vínculo (enable='N'); a linha central fica.
 * institution vem da API key (D12). Contrato: CONTRATOS_SYNC.md.
 */
// Tolerância ao legado (rodada real 27/07 + decisão Valdo 2026-08-01):
// flags '' = ausente (snFlag — não clobbera config web); idNfce '' = sem
// código; maxParcels 0 → fallback 1 (a web CONSOME parcelas — 0 quebraria).
const paymentTypeBody = z.object({
  description:              z.string().trim().min(1).max(45),
  idNfce:                   z.preprocess(v => (v === '' ? undefined : v),
    z.string().regex(/^\d{2}$/, 'id_nfce da NFC-e tem 2 dígitos').optional()),
  enable:                   snFlag(),
  appMobile:                snFlag(),
  blockForCustomerBlocked:  snFlag(),
  blockForCustomerNoLimit:  snFlag(),
  maxParcels:               z.preprocess(v => (v === 0 ? 1 : v),
    z.number().int().min(1).optional()),
  tef:                      snFlag(),
  deleted:                  snFlag('N'),
})

/**
 * @swagger
 * /payment-type/sincronize:
 *   post:
 *     summary: Sincronizar Forma de Pagamento (catálogo central + vínculo com atributos)
 *     description: >-
 *       Dedupe por descrição em setes_central.tb_payment_types (D5/D17) e
 *       vínculo em tb_institution_has_payment_types do schema do cliente
 *       (resolvido pela X-Api-Key). idNfce é gravado na CRIAÇÃO da linha
 *       central e, no reuso, só quando a central está vazia (nunca troca um
 *       código existente; SETES-SYNC#12). Atributos do vínculo (enable, appMobile, tef...) só são
 *       atualizados quando presentes no payload. deleted='S' desabilita o
 *       vínculo (enable='N'); a linha central fica.
 *     tags: [Sincronização]
 *     security: [{ ApiKeyAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [description]
 *             properties:
 *               description: { type: string, example: "CARTAO CREDITO" }
 *               idNfce: { type: string, example: "03", description: "Código da NF-e/NFC-e (2 dígitos) — na criação, e no reuso só se a central estiver vazia" }
 *               enable: { type: string, enum: [S, N] }
 *               appMobile: { type: string, enum: [S, N] }
 *               blockForCustomerBlocked: { type: string, enum: [S, N] }
 *               blockForCustomerNoLimit: { type: string, enum: [S, N] }
 *               maxParcels: { type: integer, example: 12 }
 *               tef: { type: string, enum: [S, N] }
 *               deleted: { type: string, enum: [S, N], example: "N" }
 *     responses:
 *       200:
 *         description: "{ ok, id } — id do catálogo central"
 *       400: { description: Payload inválido }
 *       401: { description: X-Api-Key inválida ou ausente }
 *       500: { description: Erro ao processar }
 */
router.post('/payment-type/sincronize', async (req: Request, res: Response) => {
  const conn = await pool.getConnection()
  try {
    const parsed = paymentTypeBody.safeParse(req.body)
    if (!parsed.success) {
      throw new HttpError(400, 'Payload inválido',
        parsed.error.issues.map(i => ({ field: i.path.join('.'), message: i.message })))
    }
    const {
      description, idNfce, enable, appMobile, blockForCustomerBlocked,
      blockForCustomerNoLimit, maxParcels, tef, deleted,
    } = parsed.data
    const { institutionId, schemaName } = req.syncClient!

    await conn.beginTransaction()
    const { id, reused } = await ensureCatalogItem(conn, 'tb_payment_types',
      { description, extras: { id_nfce: idNfce ?? null } })
    if (reused && idNfce !== undefined) await completeEmptyNfceCode(conn, id, idNfce, description)

    // Atributos do VÍNCULO: só o que veio no payload (não clobbera config web)
    const attrs: Record<string, string | number> = {}
    if (enable !== undefined)                  attrs.enable = enable
    if (appMobile !== undefined)               attrs.app_mobile = appMobile
    if (blockForCustomerBlocked !== undefined) attrs.block_for_customer_blocked = blockForCustomerBlocked
    if (blockForCustomerNoLimit !== undefined) attrs.block_for_customer_no_limit = blockForCustomerNoLimit
    if (maxParcels !== undefined)              attrs.max_parcels = maxParcels
    if (tef !== undefined)                     attrs.tef = tef
    if (deleted === 'S')                       attrs.enable = 'N' // soft delete desabilita o vínculo

    await conn.query(`USE \`${schemaName}\``)
    await upsertCatalogLink(conn, 'tb_institution_has_payment_types', 'tb_payment_types_id',
      institutionId, id, attrs)
    await conn.commit()

    res.json(syncSuccess(id))
  } catch (err: any) {
    await conn.rollback()
    if (err instanceof HttpError) {
      res.status(err.statusCode).json({ ok: false, error: err.message, fields: err.fields })
      return
    }
    logger.error('Erro em /payment-type/sincronize', { err, client: req.syncClient })
    res.status(500).json(syncError(err.message))
  } finally {
    conn.release()
  }
})

export default router
