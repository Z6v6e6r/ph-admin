'use strict';

const { socketBytes } = require('./gift-pilot-view.cjs');
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const time = t => typeof t === 'string' && /^\d{4}-\d\d-\d\dT/.test(t) &&
  Number.isFinite(Date.parse(t)) && Date.parse(t) <= Date.now() + 5000;
const states = new Map([
  ['PENDING',['REGISTERED','Ожидает оплаты']], ['PAID',['WAITING_FOR_RECEIPT','Оплачено']],
  ['REFUNDED',['REFUND_OBSERVED','Возврат']], ['DECLINED',['DECLINE_OBSERVED','Отказ банка']],
  ['CANCELLED',['CANCEL_OBSERVED','Отменено']]
]);
const labels = new Map([
  ['DEPOSIT_CONFIRMED','Банк подтвердил оплату'], ['REGISTERED','Платёж зарегистрирован'],
  ['REGISTRATION_CLAIMED','Начало регистрации'], ['REGISTRATION_UNKNOWN','Уточняем регистрацию'],
  ['INCOME_CLAIMED','Запрос чека'], ['RECOVER_SAME_REQUEST','Сверка исходного запроса'],
  ['INCOME_UNKNOWN','Касса не подтвердила приём'], ['INCOME_REVIEW','Нужна сверка чека'],
  ['BANK_UNAVAILABLE','Банк временно недоступен'], ['KKT_UNAVAILABLE','Касса временно недоступна'],
  ['RECEIPT_QUEUED','Чек поставлен в очередь'], ['DOCUMENT_VERIFIED','Чек прихода подтверждён · CloudKassir'],
  ['CERTIFICATE_ISSUED','Сертификат выпущен'], ['REFUND_HOLD_CHANGED','Выдача приостановлена для сверки возврата'],
  ['BANK_MISMATCH','Расхождение данных банка'], ['ROUTE_CLOSED','Фискальный маршрут закрыт'],
  ['PROFILE_MISMATCH','Профиль продавца изменился'], ['BANK_PROCESSING','Банк обрабатывает платёж'],
  ['BANK_ID_MISMATCH','Не совпала привязка платежа'], ['ORDER_ERROR','Ошибка обработки заказа'],
  ['DECLINE_OBSERVED','Банк отказал в оплате'], ['CANCEL_OBSERVED','Банк отменил платёж'],
  ['BASKET_INVALID','Расхождение данных заказа'], ['IDENTITY_CONFLICT','Конфликт идентификаторов'],
  ['STATUS_INVALID','Неизвестный ответ кассы'], ['DOCUMENT_UNAVAILABLE','Документ временно недоступен'],
  ['REDEMPTION_RESERVED','Номинал в резерве'], ['RESERVATION_RELEASED','Резерв снят'],
  ['DOCUMENT_MISMATCH','Расхождение данных чека'], ['ISSUE_FAILED','Ошибка выпуска'],
  ['REFUND_BEFORE_INCOME_REVIEW','Возврат до отправки чека · нужна сверка'],
  ['REFUND_OBSERVED','Банк подтвердил возврат'], ['REFUND_HOLD','Возврат на проверке']
]);
function check(ok) { if (!ok) throw Error('Invalid sales feed'); }

async function readSales() {
  const data = await socketBytes('/run/padlhub-gift04-registry.sock', 4 * 1024 * 1024);
  return JSON.parse(data.toString('utf8'));
}

function combine(pilot, raw, tenant) {
  check(typeof tenant === 'string' && uuid.test(tenant) && raw?.tenant === tenant &&
    raw.source === 'GIFT04' && raw.version === 1 && time(raw.checked) &&
    Date.now() - Date.parse(raw.checked) <= 10000 && typeof raw.more === 'boolean' &&
    Array.isArray(raw.items) && raw.items.length <= 100);
  const seen = new Set(pilot.items.map(r => r.order));
  const rows = raw.items.map(r => {
    const p = r.current;
    check(p.tenantId === tenant && typeof p.orderId === 'string' && uuid.test(p.orderId) &&
      !seen.has(p.orderId) && states.has(p.paymentStatus) && p.currency === 'RUB' &&
      Number.isSafeInteger(p.amountMinor) && (p.amountMinor === 10000 || (p.amountMinor >= 500000 && p.amountMinor <= 100000000)) &&
      Number.isSafeInteger(p.refundedMinor) && p.refundedMinor >= 0 && p.refundedMinor <= p.amountMinor &&
      (p.paymentStatus === 'REFUNDED') === (p.refundedMinor > 0) &&
      time(r.created) && time(p.occurredAt) && [r.paid,r.queued,r.verified,r.issued,r.held].every(t => t === null || time(t)) &&
      (p.paymentStatus === 'REFUNDED' || Boolean(r.paid) === (p.paymentStatus === 'PAID')) &&
      ['PENDING','UNKNOWN','QUEUED','VERIFIED'].includes(p.receiptStatus) &&
      (p.receiptStatus === 'VERIFIED') === Boolean(r.verified) && (!r.verified || r.paid || p.paymentStatus==='REFUNDED') &&
      ['PENDING','ISSUED','HOLD'].includes(p.issuanceStatus) &&
      typeof p.redemptionReserved === 'boolean' && Boolean(r.held) === p.refundHold && (!(r.held || p.refundedMinor) || p.issuanceStatus === 'HOLD') &&
      (!p.redemptionReserved || (r.issued && r.verified)) &&
      (r.issued ? r.paid && Date.parse(r.paid) <= Date.parse(r.issued) &&
        (p.paymentStatus === 'PAID' || p.paymentStatus === 'REFUNDED') &&
        typeof p.certificateId === 'string' && uuid.test(p.certificateId) && p.issuanceStatus !== 'PENDING' :
        p.certificateId === null && p.issuanceStatus !== 'ISSUED') &&
      Number.isSafeInteger(p.version) && p.version > 0 && Array.isArray(r.events) &&
      r.events.length === Math.min(20,p.version) && r.events.at(-1).reason === p.reason);
    seen.add(p.orderId);
    const [state,paymentLabel] = states.get(p.paymentStatus);
    const events = r.events.map((e,i) => {
      check(e.version === p.version - r.events.length + i + 1 && time(e.at) &&
        Number.isSafeInteger(e.refund) && e.refund >= 0 && e.refund <= p.refundedMinor &&
        typeof e.reason === 'string' && /^[A-Z_]{2,64}$/.test(e.reason));
      return {at:e.at, refund:e.refund, reason:e.reason, label:labels.get(e.reason) || 'Событие обработки заказа'};
    });
    const activations = r.activations ?? null;
    check(activations === null || (Array.isArray(activations) && activations.length <= 1 &&
      activations.every(at => r.issued && p.redemptionReserved && time(at) && Date.parse(at) >= Date.parse(r.issued))));
    const actions = r.actions ?? [];
    const kinds = new Map([['BIND_PHONE','Привязка телефона'],['RESERVE','Резерв'],['ACTIVATE','Подтверждение пополнения']]);
    check(Array.isArray(actions) && actions.length <= 20);
    for (const action of actions) {
      check(r.issued && time(action.at) && kinds.has(action.kind) && ['SUCCESS','REJECTED'].includes(action.result));
      if (action.result === 'SUCCESS') check(r.verified);
      if (action.result === 'SUCCESS' && action.kind === 'ACTIVATE') {
        check(activations?.length === 1 && Date.parse(activations[0]) === Date.parse(action.at));
        continue; // The card renders the confirmed activation separately.
      }
      if (action.result === 'SUCCESS' && action.kind === 'RESERVE' && events.some(e => e.reason === 'REDEMPTION_RESERVED')) continue;
      events.push({at:action.at,refund:0,label:kinds.get(action.kind) + (action.result === 'SUCCESS' ? ' · успешно' : ' · отказ')});
    }
    return {source:'GIFT04',order:p.orderId,created:r.created,amount:p.amountMinor,nominal:p.amountMinor,
      buyer:null,recipient:null,attempt:null,payment:null,updated:p.occurredAt,state,paymentLabel,
      confirmed:r.paid,queued:r.queued,verified:r.verified,held:r.held,refund:p.refundedMinor,
      certificate:p.certificateId,issued:r.issued,activations,canReceipt:false,canPdf:false,
      blocked:p.issuanceStatus==='HOLD',reserved:p.redemptionReserved && !activations?.length,receiptStatus:p.receiptStatus,events,moreEvents:p.version>20};
  });
  return {source:'gift106+GIFT04',checked:raw.checked,more:raw.more,items:rows.concat(pilot.items)};
}
module.exports = {readSales, combine};
