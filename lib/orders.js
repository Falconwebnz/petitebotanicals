const crypto = require('crypto');
const { PAGE_COPY } = require('./page-copy');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const OPEN_STATUSES = ['draft', 'checkout'];
const FULFILLED_STATUSES = ['paid', 'making', 'ready', 'collected'];
const CLAIM_COLUMNS = ['confirmation_status', 'notice_status'];

const STATUS_LABELS = {
  draft: 'Started',
  checkout: 'At payment',
  paid: 'Paid',
  making: 'Making',
  ready: 'Ready to collect',
  collected: 'Collected',
  cancelled: 'Cancelled',
};

const KIND_LABELS = {
  confirmation: 'Order confirmation',
  shop_notice: 'Notice to the studio',
  recovery: 'Basket reminder',
  ready: 'Ready to collect',
  message: 'Message',
  note: 'Desk note',
};

const MESSAGE_STATUS_LABELS = {
  sent: 'Sent',
  held: 'Waiting to send',
  failed: 'Not sent',
  recorded: 'On the record',
};

function cleanLine(value, max) {
  return String(value == null ? '' : value)
    .replace(/[\u0000\r\n]+/g, ' ')
    .trim()
    .slice(0, max);
}

function cleanEmail(value) {
  return cleanLine(value, 120).replace(/\s+/g, '').toLowerCase();
}

function validEmail(email) {
  return EMAIL_RE.test(String(email || ''));
}

function cleanPhone(value) {
  return String(value == null ? '' : value)
    .replace(/[^\d+\s()-]/g, '')
    .trim()
    .slice(0, 20);
}

function digits(value) {
  return String(value || '').replace(/\D/g, '');
}

function padlockCode(phone) {
  const found = digits(phone);
  return found.length >= 4 ? found.slice(-4) : '';
}

function customerFromBody(body) {
  body = body || {};
  return {
    name: cleanLine(body.customer_name, 80),
    email: cleanEmail(body.customer_email),
    phone: cleanPhone(body.customer_phone),
  };
}

function readCustomer(body, method) {
  const customer = customerFromBody(body);
  const errors = {};
  if (customer.name.length < 2) errors.name = 'Please give the full name for the order.';
  if (!validEmail(customer.email)) errors.email = 'Please check the email. We need one we can write to.';
  if (digits(customer.phone).length < 8) {
    errors.phone = method === 'delivery'
      ? 'Please add a mobile number we can use if we need to reach you.'
      : 'Enter the mobile number you want us to text. The padlock code is its last four digits.';
  }
  return Object.assign({}, customer, { errors });
}

function shopName(name) {
  return String(name || '').replace(/\s*\(starter\)\s*/gi, ' ').trim();
}

function snapshotItems(items) {
  return (items || []).map((item) => {
    const product = item.product || {};
    return {
      id: Number(product.id) || 0,
      name: shopName(product.name),
      size: String(product.size || ''),
      qty: Math.max(1, Math.floor(Number(item.qty) || 1)),
      unit_cents: Number(product.price_cents) || 0,
      line_cents: Number(item.lineTotal) || 0,
    };
  }).filter((item) => item.id && item.name);
}

function parseItems(json) {
  try {
    const rows = JSON.parse(json || '[]');
    return Array.isArray(rows) ? rows : [];
  } catch (err) {
    return [];
  }
}

function lineLabel(item) {
  const name = item.name || 'Item';
  return item.size ? name + ' · ' + item.size : name;
}

function formatMoney(cents) {
  const n = Number(cents) || 0;
  return '$' + (n / 100).toLocaleString('en-NZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function itemsText(items) {
  return (items || []).map((item) => {
    const qty = Math.max(1, Math.floor(Number(item.qty) || 1));
    const line = item.line_cents != null && item.line_cents !== ''
      ? Number(item.line_cents)
      : (Number(item.unit_cents) || 0) * qty;
    return lineLabel(item) + ' × ' + qty + ' — ' + formatMoney(line);
  }).join('\n');
}

function orderNumber(id) {
  return 'PB-' + String(Number(id) || 0).padStart(4, '0');
}

function newToken() {
  return crypto.randomBytes(24).toString('hex');
}

function validToken(value) {
  return /^[a-f0-9]{48}$/.test(String(value || ''));
}

function customerFromSession(session) {
  const details = (session && session.customer_details) || {};
  const intent = session && session.payment_intent;
  const intentId = intent && typeof intent === 'object' ? intent.id : intent;
  const customer = session && session.customer;
  const customerId = customer && typeof customer === 'object' ? customer.id : customer;
  return {
    name: cleanLine(details.name, 80),
    email: cleanEmail(details.email || (session && session.customer_email)),
    phone: cleanPhone(details.phone),
    amount_cents: Number(session && session.amount_total) || 0,
    payment_intent: cleanLine(intentId, 80),
    customer_id: cleanLine(customerId, 80),
  };
}

function mergeCustomer(order, incoming) {
  order = order || {};
  incoming = incoming || {};
  return {
    customer_name: incoming.name || order.customer_name || '',
    customer_email: incoming.email || order.customer_email || '',
    customer_phone: incoming.phone || order.customer_phone || '',
  };
}

function padlockFor(order) {
  const fromPhone = padlockCode(order && order.customer_phone);
  if (fromPhone) return fromPhone;
  const note = digits(order && order.note);
  return note.length === 4 ? note : '';
}

function originOf(origin) {
  return String(origin || '').replace(/\/$/, '');
}

function confirmationLetter(order, items, origin) {
  const number = orderNumber(order.id);
  const code = padlockFor(order);
  const lines = [
    'Hello ' + (order.customer_name || 'there') + ',',
    '',
    'Thank you. We have your order ' + number + '.',
    '',
    itemsText(items) || 'The basket was empty when this letter was written.',
    'Total ' + formatMoney(order.amount_cents),
    '',
  ];
  if ((order.fulfilment || 'pickup') !== 'delivery') {
    lines.push('Click and collect from the lockbox in Rangiora.');
    if (code) lines.push('The padlock code is the last four digits of your mobile (' + code + ').');
    lines.push('We’ll text you when the order is in the lockbox, and where to collect it. Please collect it within 7 days of that text.');
  } else if (order.note) {
    lines.push('Delivery note: ' + order.note);
  }
  if (order.note && order.fulfilment !== 'delivery' && order.note !== code && digits(order.note) !== code) {
    lines.push('', 'Your note: ' + order.note);
  }
  if (order.receipt_token) {
    lines.push('', 'Keep a copy of this order: ' + originOf(origin) + '/order/' + order.receipt_token);
  }
  lines.push('', 'To ask about this order, write to ' + PAGE_COPY.contact_email + '.', '', 'Petite Botanicals', 'Canterbury, New Zealand');
  return {
    kind: 'confirmation',
    subject: 'Your Petite Botanicals order ' + number,
    text: lines.join('\n'),
  };
}

function shopNotice(order, items) {
  const number = orderNumber(order.id);
  const code = padlockFor(order);
  const lines = [
    'New paid order ' + number,
    '',
    order.customer_name || 'No name',
    order.customer_email || 'No email',
    order.customer_phone || 'No mobile',
  ];
  if (code) lines.push('Padlock code ' + code);
  lines.push('', itemsText(items) || 'No items recorded.', 'Total ' + formatMoney(order.amount_cents), '');
  lines.push('Fulfilment: ' + (order.fulfilment || 'pickup'));
  if (order.note) lines.push('Note: ' + order.note);
  lines.push('', 'Reply to this email to write to the customer.');
  return {
    kind: 'shop_notice',
    subject: 'New order ' + number + ' — ' + (order.customer_name || 'customer'),
    text: lines.join('\n'),
  };
}

function recoveryLetter(order, items, origin) {
  const number = orderNumber(order.id);
  const link = order.receipt_token ? originOf(origin) + '/checkout/recover/' + order.receipt_token : '';
  return {
    kind: 'recovery',
    subject: 'Your Petite Botanicals basket is still here',
    text: [
      'Hello ' + (order.customer_name || 'there') + ',',
      '',
      'You started order ' + number + ' and payment was not finished. Nothing was charged. The basket is saved:',
      '',
      itemsText(items) || 'The basket details are on our desk.',
      'Total ' + formatMoney(order.amount_cents),
      '',
      link ? 'Return to it here: ' + link : 'Return to the shop to check out again.',
      '',
      'Questions: ' + PAGE_COPY.contact_email,
      '',
      'Petite Botanicals',
    ].join('\n'),
  };
}

function readyLetter(order, items) {
  const number = orderNumber(order.id);
  const code = padlockFor(order);
  return {
    kind: 'ready',
    subject: 'Your Petite Botanicals order ' + number + ' is ready',
    text: [
      'Hello ' + (order.customer_name || 'there') + ',',
      '',
      'Order ' + number + ' is in the lockbox.',
      code ? 'The padlock code is the last four digits of your mobile (' + code + ').' : '',
      'Please collect it within 7 days. Reply if you need longer.',
      '',
      itemsText(items),
      '',
      'Questions: ' + PAGE_COPY.contact_email,
      '',
      'Petite Botanicals',
    ].filter(Boolean).join('\n'),
  };
}

function textScript(order) {
  const number = orderNumber(order.id);
  const code = padlockFor(order);
  return [
    'Petite Botanicals: order ' + number + ' is in the lockbox.',
    code
      ? 'Your code is the last four digits of this mobile (' + code + ').'
      : 'Your code is the last four digits of this mobile.',
    'Please collect it within 7 days. Reply to this text if you need longer.',
  ].join(' ');
}

function mailto({ to, subject, body }) {
  if (!validEmail(to)) return '';
  return 'mailto:' + to + '?subject=' + encodeURIComponent(subject || '') + '&body=' + encodeURIComponent(body || '');
}

function claimSql(column) {
  if (!CLAIM_COLUMNS.includes(column)) throw new Error('Unknown order column');
  return 'UPDATE orders SET ' + column + ' = ? WHERE id = ? AND (' + column + " IS NULL OR " + column + " = '')";
}

function statusLabel(status) {
  return STATUS_LABELS[status] || status || '';
}

function kindLabel(kind) {
  return KIND_LABELS[kind] || kind || '';
}

function messageStatusLabel(status) {
  return MESSAGE_STATUS_LABELS[status] || status || '';
}

function shopWhen(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('en-NZ', {
    timeZone: 'Pacific/Auckland',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

function nextPaidStatus(current) {
  return ['making', 'ready', 'collected', 'cancelled'].includes(current) ? current : 'paid';
}

module.exports = {
  OPEN_STATUSES,
  FULFILLED_STATUSES,
  STATUS_LABELS,
  cleanLine,
  cleanEmail,
  validEmail,
  cleanPhone,
  digits,
  padlockCode,
  customerFromBody,
  readCustomer,
  snapshotItems,
  parseItems,
  lineLabel,
  formatMoney,
  itemsText,
  orderNumber,
  newToken,
  validToken,
  customerFromSession,
  mergeCustomer,
  padlockFor,
  confirmationLetter,
  shopNotice,
  recoveryLetter,
  readyLetter,
  textScript,
  mailto,
  claimSql,
  statusLabel,
  kindLabel,
  messageStatusLabel,
  shopWhen,
  nextPaidStatus,
};
