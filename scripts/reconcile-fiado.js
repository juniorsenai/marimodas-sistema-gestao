/*
 * Reconcilia recebimentos de fiado com as parcelas existentes no Firestore.
 * Uso: node scripts/reconcile-fiado.js          (somente prévia)
 *      node scripts/reconcile-fiado.js --apply  (aplica com precondição de versão)
 */
'use strict';

const path = require('path');
const auth = require(path.join(process.env.APPDATA, 'npm', 'node_modules', 'firebase-tools', 'lib', 'auth.js'));
const PROJECT = 'marimodas-794e4';
const BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;

function decode(value) {
  if (!value) return null;
  if ('stringValue' in value) return value.stringValue;
  if ('integerValue' in value) return Number(value.integerValue);
  if ('doubleValue' in value) return value.doubleValue;
  if ('booleanValue' in value) return value.booleanValue;
  if ('timestampValue' in value) return value.timestampValue;
  if ('nullValue' in value) return null;
  if ('mapValue' in value) return decodeFields(value.mapValue.fields || {});
  if ('arrayValue' in value) return (value.arrayValue.values || []).map(decode);
  return null;
}

function decodeFields(fields) {
  return Object.fromEntries(Object.entries(fields || {}).map(([key, value]) => [key, decode(value)]));
}

function encode(value) {
  if (value === null || value === undefined) return { nullValue: null };
  if (typeof value === 'string') return { stringValue: value };
  if (typeof value === 'number') return { doubleValue: value };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(encode) } };
  return { mapValue: { fields: Object.fromEntries(Object.entries(value).map(([key, item]) => [key, encode(item)])) } };
}

async function listCollection(collection, token) {
  const documents = [];
  let pageToken = '';
  do {
    const url = `${BASE}/${collection}?pageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
    const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
    if (!response.ok) throw new Error(await response.text());
    const body = await response.json();
    documents.push(...(body.documents || []));
    pageToken = body.nextPageToken || '';
  } while (pageToken);
  return documents.map(document => ({
    id: document.name.split('/').pop(),
    name: document.name,
    updateTime: document.updateTime,
    ...decodeFields(document.fields)
  }));
}

function money(value) { return Number(value || 0).toFixed(2); }

function sameAllocations(current, expected) {
  const normalize = list => (list || []).map(item => ({
    paymentId: item.paymentId || '', debtId: item.debtId || '', saleId: item.saleId || '', amount: Number(item.amount || 0)
  }));
  return JSON.stringify(normalize(current)) === JSON.stringify(normalize(expected));
}

async function main() {
  const account = auth.getGlobalDefaultAccount();
  if (!account) throw new Error('Execute firebase login antes da reconciliação.');
  const access = await auth.getAccessToken(account.tokens.refresh_token, []);
  const token = access.access_token;
  const [entries, clients] = await Promise.all([
    listCollection('financialEntries', token),
    listCollection('clients', token)
  ]);
  const clientsById = new Map(clients.map(client => [client.id, client]));
  const clientIds = [...new Set(entries.filter(entry => entry.source === 'credit_payment' && entry.status === 'paid').map(entry => entry.clientId).filter(Boolean))];
  const updates = [];
  const report = [];
  const reconciledAt = new Date().toISOString();

  for (const clientId of clientIds) {
    const clientEntries = entries.filter(entry => entry.clientId === clientId);
    const debts = clientEntries.filter(entry =>
      entry.type === 'income' && entry.paymentMethod === 'CREDITO_LOJA' &&
      entry.source !== 'credit_payment' && entry.status !== 'cancelled'
    ).map(entry => {
      const amount = Number(entry.amount || 0);
      const received = Number(entry.receivedAmount || 0);
      const original = Number(entry.originalAmount || (entry.status === 'settled' ? amount : amount + received));
      return { ...entry, existingPaymentAllocations: entry.paymentAllocations || [], original, remaining: original, applied: 0, paymentAllocations: [] };
    }).sort((a, b) => String(a.dueDate || '').localeCompare(String(b.dueDate || '')) || String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    const payments = clientEntries.filter(entry => entry.source === 'credit_payment' && entry.status === 'paid')
      .sort((a, b) => String(a.paidAt || a.createdAt || '').localeCompare(String(b.paidAt || b.createdAt || '')));
    const before = debts.filter(debt => debt.status === 'pending').reduce((sum, debt) => sum + Number(debt.amount || 0), 0);

    for (const payment of payments) {
      let remaining = Number(payment.amount || 0);
      const paidAt = Date.parse(payment.paidAt || payment.createdAt || 0);
      const allocations = [];
      for (const debt of debts) {
        if (remaining <= 0.001) break;
        if (Date.parse(debt.createdAt || 0) > paidAt + 1000 || debt.remaining <= 0.001) continue;
        const applied = Math.min(debt.remaining, remaining);
        debt.remaining = Number((debt.remaining - applied).toFixed(2));
        debt.applied = Number((debt.applied + applied).toFixed(2));
        remaining = Number((remaining - applied).toFixed(2));
        const allocation = { paymentId: payment.id, debtId: debt.id, saleId: debt.saleId || '', amount: Number(applied.toFixed(2)) };
        debt.paymentAllocations.push(allocation);
        allocations.push({ debtId: debt.id, saleId: debt.saleId || '', amount: allocation.amount });
      }
      if (Math.abs(Number(payment.unappliedAmount || 0) - remaining) > 0.001 || !sameAllocations(payment.allocations, allocations) || payment.reconciliationVersion !== 1) {
        updates.push({ document: payment, fields: { allocations, unappliedAmount: remaining, reconciliationVersion: 1, reconciledAt } });
      }
      payment.rebuiltUnapplied = remaining;
    }

    for (const debt of debts) {
      const status = debt.remaining <= 0.001 ? 'settled' : 'pending';
      const changed = Math.abs(Number(debt.amount || 0) - debt.remaining) > 0.001 ||
        Math.abs(Number(debt.receivedAmount || 0) - debt.applied) > 0.001 || debt.status !== status ||
        Number(debt.originalAmount || 0) !== debt.original || !sameAllocations(debt.existingPaymentAllocations, debt.paymentAllocations);
      if (changed || debt.reconciliationVersion !== 1) {
        updates.push({ document: debt, fields: {
          amount: debt.remaining, originalAmount: debt.original, receivedAmount: debt.applied,
          paymentAllocations: debt.paymentAllocations, status, reconciliationVersion: 1, reconciledAt,
          settledAt: status === 'settled' ? reconciledAt : null
        } });
      }
    }

    const after = debts.reduce((sum, debt) => sum + debt.remaining, 0);
    const unapplied = payments.reduce((sum, payment) => sum + Number(payment.rebuiltUnapplied || 0), 0);
    if (Math.abs(before - after) > 0.001 || debts.some(debt => Math.abs(Number(debt.receivedAmount || 0) - debt.applied) > 0.001)) {
      report.push({ client: clientsById.get(clientId)?.name || clientEntries[0]?.clientName || clientId, before, after, difference: after - before, payments: payments.length, unapplied });
    }
  }

  console.log(`Clientes corrigidos: ${report.length}`);
  report.sort((a, b) => Math.abs(b.difference) - Math.abs(a.difference)).forEach(item =>
    console.log(`${item.client}: R$ ${money(item.before)} -> R$ ${money(item.after)}${item.unapplied > 0.001 ? ` | não aplicado: R$ ${money(item.unapplied)}` : ''}`)
  );
  console.log(`Documentos a atualizar: ${updates.length}`);
  if (!process.argv.includes('--apply')) {
    console.log('Prévia concluída. Use --apply para gravar.');
    return;
  }

  for (let index = 0; index < updates.length; index += 400) {
    const chunk = updates.slice(index, index + 400);
    const writes = chunk.map(({ document, fields }) => {
      const encodedFields = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined).map(([key, value]) => [key, key === 'reconciledAt' || key === 'settledAt' && value ? { timestampValue: value } : encode(value)]));
      return {
        update: { name: document.name, fields: encodedFields },
        updateMask: { fieldPaths: Object.keys(encodedFields) },
        currentDocument: { updateTime: document.updateTime }
      };
    });
    const response = await fetch(`https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents:batchWrite`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ writes })
    });
    if (!response.ok) throw new Error(await response.text());
    const result = await response.json();
    const failed = (result.status || []).filter(status => status.code && status.code !== 0);
    if (failed.length) throw new Error(`Falha em ${failed.length} atualizações: ${JSON.stringify(failed)}`);
  }
  console.log('Reconciliação aplicada com sucesso.');
}

main().catch(error => { console.error(error.message || error); process.exit(1); });
