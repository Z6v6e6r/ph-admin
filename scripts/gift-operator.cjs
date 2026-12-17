'use strict';

const { request } = require('node:http');

const errors = {
  INPUT: 'Проверьте код и номер телефона клиента.',
  NOT_FOUND: 'Сертификат не найден. Проверьте код целиком.',
  INELIGIBLE: 'Этот сертификат доступен только для проверки.',
  REFUND: 'Оформлен или начат возврат. Активация запрещена.',
  UNPAID: 'Оплата не подтверждена.',
  UNVERIFIED: 'Выпуск сертификата или чек не подтверждены.',
  STALE: 'Нет свежей сверки с банком. Дождитесь обновления статуса.',
  BOUND: 'Телефон уже привязан. Смена номера недоступна.',
  PHONE: 'Номер не совпадает с привязанным телефоном клиента.',
  BUSY: 'Сертификат уже взят в работу.',
  RESERVATION: 'Подтвердить пополнение может только сотрудник, взявший сертификат в работу.',
  AMOUNT: 'Сумма отличается от номинала сертификата.',
  REFERENCE: 'Этот номер операции Viva уже указан для другого сертификата.',
  DELIVERY: 'Письма ещё отправляются. Повторите проверку позже.',
  EXPIRED: 'Срок действия сертификата истёк.',
  USED: 'Сертификат уже использован.',
  CONFLICT: 'Эта операция уже зарегистрирована. Обновите проверку.'
};

function privateService(input) {
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath: '/run/padlhub-gift-operator.sock', path: '/service', method: 'POST',
      headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(6000)
    }, res => {
      const chunks = [];
      let size = 0;
      res.on('error', reject);
      res.on('data', chunk => {
        size += chunk.length;
        if (size > 16384) return res.destroy(new Error('Invalid service result'));
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error('Service unavailable'));
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.end(JSON.stringify(input));
  });
}

function parse(body, action) {
  let input;
  try { input = JSON.parse(body.toString('utf8')); } catch { return; }
  const fields = ['code', 'phone', 'certificateId'];
  if (action === 'activate') fields.push('confirmed', 'amountMinor', 'externalReference', 'reservationId');
  if (!input || Object.keys(input).length !== fields.length || !fields.every(k => Object.hasOwn(input, k))) return;
  if (typeof input.code !== 'string' || !/^PhuL02-[A-Z0-9]{6}$/i.test(input.code)) return;
  return input;
}

function decorate(verified, state) {
  if (!state || state.source !== 'GIFT04' || verified.source !== state.source ||
      verified.certificateNumber !== state.certificateNumber || verified.amountMinor !== state.amountMinor ||
      state.currency !== 'RUB' || !['ACTIVATED','NOT_ACTIVATED'].includes(state.activationStatus) ||
      !['BOUND','UNBOUND'].includes(state.bindingStatus) ||
      ![null, 'bind-phone', 'reserve', 'resume', 'activate', 'busy'].includes(state.serviceStep))
    throw new Error('Certificate mismatch');
  const ready = state.paymentStatus === 'PAID' && state.refundStatus === 'NONE' &&
    verified.paymentStatus === 'PAID' && verified.refundStatus === 'NONE' && verified.issuedAt &&
    verified.activationStatus === 'NOT_ACTIVATED' && verified.bindingStatus !== 'UNKNOWN';
  const actions = state.operatorActions.map(a => {
    if (!/^[a-f0-9]{10}$/.test(a.actorRef) || !['BIND_PHONE','RESERVE','ACTIVATE'].includes(a.kind) ||
        !['SUCCESS','REJECTED'].includes(a.result)) throw new Error('Invalid action');
    return { kind:a.kind, result:a.result, actorRef:a.actorRef, occurredAt:new Date(a.occurredAt).toISOString() };
  });
  return { ...verified, activationStatus:state.activationStatus, status:state.activationStatus,
    bindingStatus:state.bindingStatus, operatorActions:actions,
    ...(state.validUntil ? {validUntil:new Date(state.validUntil).toISOString()} : {}),
    ...(state.serviceBlock === 'EXPIRED' && state.activationStatus !== 'ACTIVATED' ? {status:'EXPIRED'} : {}),
    serviceStep:ready ? state.serviceStep : null,
    ...(Object.hasOwn(errors,state.serviceBlock) ? {serviceMessage:errors[state.serviceBlock]} : {}),
    ...(ready && state.serviceStep === 'activate' && /^[a-f0-9-]{36}$/.test(state.reservationId)
      ? {reservationId:state.reservationId} : {}) };
}

function historyPage(page) {
  const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
  if (!Array.isArray(page.items) || page.items.length > 25 || (page.next !== null && !uuid.test(page.next)))
    throw new Error('Invalid registry page');
  return {next:page.next, items:page.items.map(row => {
    const {eventId,orderId,certificateId,kind,result,amountMinor,actor,client} = row;
    if (![eventId,orderId,certificateId].every(id => typeof id === 'string' && uuid.test(id)) ||
        !['BIND_PHONE','RESERVE','ACTIVATE'].includes(kind) || !['SUCCESS','REJECTED'].includes(result) ||
        !Number.isSafeInteger(amountMinor) || ![actor,client].every(v => typeof v === 'string' && /^[a-f0-9]{10}$/.test(v)))
      throw new Error('Invalid registry event');
    return {eventId,orderId,certificateId,kind,result,amountMinor,actor,client,
      occurredAt:new Date(row.occurredAt).toISOString(),
      reason:Object.hasOwn(errors,row.reason) ? errors[row.reason] : ''};
  })};
}

module.exports = { historyPage, privateService, parse, decorate, errors };
