import { Router } from 'express'
import { syncAuthMiddleware } from './sync.auth.middleware'

import bankaccountRouter           from './endpoints/bankaccount'
import brandRouter                 from './endpoints/brand'
import carrierRouter               from './endpoints/carrier'
import cashierRouter               from './endpoints/cashier'
import categoryRouter              from './endpoints/category'
import customerRouter              from './endpoints/customer'
import filexmlRouter               from './endpoints/filexml'
import financialRouter             from './endpoints/financial'
import invoiceRouter               from './endpoints/invoice'
import invoicemerchandiseRouter    from './endpoints/invoicemerchandise'
import invoicereturnRouter         from './endpoints/invoicereturn'
import invoiceserviceRouter        from './endpoints/invoiceservice'
import financialplansRouter        from './endpoints/financialplans'
import financialstatementRouter    from './endpoints/financialstatement'
import measureRouter               from './endpoints/measure'
import merchandiseRouter           from './endpoints/merchandise'
import observationRouter           from './endpoints/observation'
import orderpurchaseRouter         from './endpoints/orderpurchase'
import ordersaleRouter             from './endpoints/ordersale'
import orderserviceRouter          from './endpoints/orderservice'
import orderstockadjustRouter      from './endpoints/orderstockadjust'
import serviceRouter               from './endpoints/service'
import packageRouter               from './endpoints/package'
import paymenttypeRouter           from './endpoints/paymenttype'
import priceRouter                 from './endpoints/price'
import pricelistRouter             from './endpoints/pricelist'
import promotionRouter             from './endpoints/promotion'
import providerRouter  from './endpoints/provider'
import salesmanRouter from './endpoints/salesman'
import stockbalanceRouter          from './endpoints/stockbalance'
import stocklistRouter             from './endpoints/stocklist'
import stockstatementRouter        from './endpoints/stockstatement'
import taxesIbscbsRouter          from './endpoints/taxesibscbs'
import taxruleRouter               from './endpoints/taxrule'
import userRouter                  from './endpoints/user'
import synckeyRouter               from './endpoints/synckey'

const router = Router()

// Estado da chave (D-SY13) — ANTES do guard abaixo: o guard faz next('router')
// em todo caminho sem 'sincronize' (rota registrada depois dele nunca seria
// alcançada) e a consulta lê o banco sem o cache do middleware.
router.use(synckeyRouter)

// Auth apenas para rotas /sincronize — deixa outras passarem sem bloquear
router.use((req, res, next) => {
  if (!req.path.toLowerCase().includes('sincronize')) return next('router')
  syncAuthMiddleware(req, res, next)
})

router.use(bankaccountRouter)
router.use(brandRouter)
router.use(carrierRouter)
router.use(cashierRouter)
router.use(categoryRouter)
router.use(customerRouter)
router.use(filexmlRouter)
router.use(financialRouter)
router.use(invoiceRouter)
router.use(invoicemerchandiseRouter)
router.use(invoicereturnRouter)
router.use(invoiceserviceRouter)
router.use(financialplansRouter)
router.use(financialstatementRouter)
router.use(measureRouter)
router.use(merchandiseRouter)
router.use(observationRouter)
router.use(orderpurchaseRouter)
router.use(ordersaleRouter)
router.use(orderserviceRouter)
router.use(orderstockadjustRouter)
router.use(serviceRouter)
router.use(packageRouter)
router.use(paymenttypeRouter)
router.use(priceRouter)
router.use(pricelistRouter)
router.use(promotionRouter)
router.use(providerRouter)
router.use(salesmanRouter)
router.use(stockbalanceRouter)
router.use(stocklistRouter)
router.use(stockstatementRouter)
router.use(taxesIbscbsRouter)
router.use(taxruleRouter)
router.use(userRouter)

export default router
