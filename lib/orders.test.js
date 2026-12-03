const test = require('node:test');
const assert = require('node:assert/strict');
const {
  readCustomer,
  snapshotItems,
  customerFromSession,
  mergeCustomer,
  confirmationLetter,
  shopNotice,
  recoveryLetter,
  readyLetter,
  textScript,
  padlockFor,
  orderNumber,
  claimSql,
  mailto,
  validToken,
  newToken,
  nextPaidStatus,
  parseItems,
} = require('./orders');
const { deliverLetter, deliverShopForm, deliverEnquiry, enquiryLetter, formDelivered, mailHost } = require('./correspondence');

const cart = {
  items: [
    {
      product: { id: 1, name: 'Aurielle (starter)', size: '10 ml', price_cents: 1500 },
      qty: 2,
      lineTotal: 3000,
    },
  ],
};

test('checkout requires a name, a real email, and a mobile', () => {
  const missing = readCustomer({ customer_name: 'A', customer_email: 'not-an-email', customer_phone: '1234' }, 'pickup');
  assert.ok(missing.errors.name);
  assert.ok(missing.errors.email);
  assert.match(missing.errors.phone, /padlock code/);
  const ok = readCustomer({
    customer_name: 'Ana Moss',
    customer_email: 'Ana@Example.com',
    customer_phone: '021 555 0188',
  }, 'pickup');
  assert.deepEqual(ok.errors, {});
  assert.equal(ok.email, 'ana@example.com');
  assert.equal(ok.phone, '021 555 0188');
});

test('a paid basket keeps the product name and price', () => {
  const items = snapshotItems(cart.items);
  assert.deepEqual(items, [{
    id: 1,
    name: 'Aurielle',
    size: '10 ml',
    qty: 2,
    unit_cents: 1500,
    line_cents: 3000,
  }]);
});

test('Stripe customer details fill an order that only had a padlock note', () => {
  const incoming = customerFromSession({
    id: 'cs_test_123',
    payment_status: 'paid',
    amount_total: 1800,
    customer_email: 'ana@example.com',
    customer_details: { name: 'Ana Moss', email: 'ana@example.com', phone: '+64215550188' },
    payment_intent: 'pi_123',
    customer: 'cus_123',
  });
  const merged = mergeCustomer({ customer_name: '', customer_email: '', customer_phone: '', note: '0188' }, incoming);
  assert.equal(merged.customer_name, 'Ana Moss');
  assert.equal(merged.customer_email, 'ana@example.com');
  assert.equal(merged.customer_phone, '+64215550188');
  assert.equal(incoming.amount_cents, 1800);
  assert.equal(incoming.payment_intent, 'pi_123');
  assert.equal(padlockFor(merged), '0188');
});

test('checkout details are kept when Stripe does not send a name', () => {
  const merged = mergeCustomer(
    { customer_name: 'Ana Moss', customer_email: 'ana@example.com', customer_phone: '0215550188' },
    customerFromSession({ customer_details: { email: 'ana@example.com' }, amount_total: 1500 })
  );
  assert.equal(merged.customer_name, 'Ana Moss');
  assert.equal(merged.customer_phone, '0215550188');
});

test('confirmation, studio notice, reminder, and lockbox text name the buyer and the basket', () => {
  const order = {
    id: 12,
    customer_name: 'Ana Moss',
    customer_email: 'ana@example.com',
    customer_phone: '021 555 0188',
    fulfilment: 'pickup',
    note: 'After 5 if you can',
    amount_cents: 3000,
    receipt_token: 'a'.repeat(48),
  };
  const items = snapshotItems(cart.items);
  const confirmation = confirmationLetter(order, items, 'https://shop.example');
  assert.equal(confirmation.subject, 'Your Petite Botanicals order PB-0012');
  assert.match(confirmation.text, /Aurielle · 10 ml × 2 — \$30\.00/);
  assert.match(confirmation.text, /padlock code is the last four digits of your mobile \(0188\)/);
  assert.match(confirmation.text, /After 5 if you can/);
  assert.match(confirmation.text, /\/order\/a{48}/);
  assert.match(confirmation.text, /hello@petitebotanicals\.co\.nz/);
  const notice = shopNotice(order, items);
  assert.match(notice.subject, /Ana Moss/);
  assert.match(notice.text, /Reply to this email to write to the customer/);
  assert.match(notice.text, /ana@example.com/);
  const recovery = recoveryLetter(order, items, 'https://shop.example');
  assert.match(recovery.text, /Nothing was charged/);
  assert.match(recovery.text, /\/checkout\/recover\/a{48}/);
  const ready = readyLetter(order, items);
  assert.match(ready.text, /in the lockbox/);
  assert.match(textScript(order), /0188/);
  assert.equal(orderNumber(12), 'PB-0012');
});

test('old item records without names still parse', () => {
  assert.deepEqual(parseItems('[{"id":1,"qty":1}]'), [{ id: 1, qty: 1 }]);
  assert.deepEqual(parseItems('nope'), []);
});

test('a paid order is not pushed back to paid while it is being made', () => {
  assert.equal(nextPaidStatus('making'), 'making');
  assert.equal(nextPaidStatus('checkout'), 'paid');
});

test('mail links and receipt tokens stay well formed', () => {
  const link = mailto({ to: 'ana@example.com', subject: 'Order PB-0012', body: 'Hello Ana' });
  assert.match(link, /^mailto:ana@example.com\?subject=/);
  assert.equal(mailto({ to: 'not-an-email', subject: 'x', body: 'y' }), '');
  const token = newToken();
  assert.equal(validToken(token), true);
  assert.equal(validToken('short'), false);
  assert.equal(claimSql('confirmation_status').startsWith('UPDATE orders SET confirmation_status'), true);
  assert.throws(() => claimSql('note'));
});

test('the studio mailbox host is smtp.hostinger.com', () => {
  const previous = process.env.SMTP_HOST;
  process.env.SMTP_HOST = 'smpt.hostinger.com';
  try {
    assert.equal(mailHost(), 'smtp.hostinger.com');
  } finally {
    if (previous == null) delete process.env.SMTP_HOST;
    else process.env.SMTP_HOST = previous;
  }
});

test('an unactivated form handoff is not treated as a delivered contact note', () => {
  assert.equal(formDelivered({ success: 'false', message: "This form needs Activation. We've sent you an email." }), false);
  assert.equal(formDelivered({ success: 'true' }), true);
  assert.equal(formDelivered({ success: true }), true);
});

test('a contact note tells the studio and sends the enquirer a confirmation', async () => {
  const letter = enquiryLetter({ name: 'Ana Moss', topic: 'An order' }, 'hello@petitebotanicals.co.nz');
  assert.equal(letter.subject, 'We received your note — Petite Botanicals');
  assert.match(letter.text, /Hello Ana Moss/);
  assert.match(letter.text, /about An order/);
  assert.match(letter.text, /hello@petitebotanicals\.co\.nz/);
  const previous = {
    SMTP_HOST: process.env.SMTP_HOST,
    SMTP_USER: process.env.SMTP_USER,
    SMTP_PASS: process.env.SMTP_PASS,
  };
  process.env.SMTP_HOST = 'smtp.example';
  process.env.SMTP_USER = 'hello@petitebotanicals.co.nz';
  process.env.SMTP_PASS = 'secret';
  const calls = [];
  try {
    const sent = await deliverEnquiry({
      note: { name: 'Ana Moss', email: 'ana@example.com', topic: 'An order', message: 'Where is my order?' },
      inbox: 'hello@petitebotanicals.co.nz',
      origin: 'https://petitebotanicals.co.nz',
      studioLetter: { subject: 'Petite Botanicals — An order', text: 'Ana wrote' },
      send: async (args) => {
        calls.push(args);
        return { status: 'sent' };
      },
    });
    assert.equal(sent.ok, true);
    assert.equal(sent.copy, true);
    assert.equal(calls[0].to, 'hello@petitebotanicals.co.nz');
    assert.equal(calls[0].replyTo, 'ana@example.com');
    assert.equal(calls[1].to, 'ana@example.com');
    assert.equal(calls[1].replyTo, 'hello@petitebotanicals.co.nz');
    assert.match(calls[1].letter.text, /We have your note/);
    let quietCalls = 0;
    const quiet = await deliverEnquiry({
      note: { name: 'Ana Moss', email: 'ana@example.com', topic: 'An order', message: 'Where is my order?' },
      inbox: 'hello@petitebotanicals.co.nz',
      origin: 'https://petitebotanicals.co.nz',
      studioLetter: { subject: 'Petite Botanicals — An order', text: 'Ana wrote' },
      send: async () => {
        quietCalls += 1;
        return { status: 'failed' };
      },
    });
    assert.equal(quiet.ok, false);
    assert.equal(quiet.copy, false);
    assert.equal(quietCalls, 1);
  } finally {
    Object.keys(previous).forEach((key) => {
      if (previous[key] == null) delete process.env[key];
      else process.env[key] = previous[key];
    });
  }
});

test('a contact note is not treated as delivered when the studio mailbox is not configured', async () => {
  const previous = {
    SMTP_HOST: process.env.SMTP_HOST,
    SMTP_USER: process.env.SMTP_USER,
    SMTP_PASS: process.env.SMTP_PASS,
    RESEND_API_KEY: process.env.RESEND_API_KEY,
    MAIL_FROM: process.env.MAIL_FROM,
  };
  delete process.env.SMTP_HOST;
  delete process.env.SMTP_USER;
  delete process.env.SMTP_PASS;
  delete process.env.RESEND_API_KEY;
  delete process.env.MAIL_FROM;
  try {
    const handed = await deliverEnquiry({
      note: { name: 'Ana Moss', email: 'ana@example.com', topic: 'An order', message: 'Where is my order?' },
      inbox: 'hello@petitebotanicals.co.nz',
      origin: 'https://petitebotanicals.co.nz',
      studioLetter: { subject: 'Petite Botanicals — An order', text: 'Ana wrote' },
      send: async () => {
        throw new Error('mailbox was not configured');
      },
    });
    assert.equal(handed.ok, false);
    assert.equal(handed.copy, false);
    assert.match(handed.detail, /mailbox settings are missing/);
  } finally {
    Object.keys(previous).forEach((key) => {
      if (previous[key] == null) delete process.env[key];
      else process.env[key] = previous[key];
    });
  }
});

test('a studio notice is handed to the inbox, and a customer letter waits when mail is not configured', async () => {
  const previous = {
    SMTP_HOST: process.env.SMTP_HOST,
    SMTP_USER: process.env.SMTP_USER,
    SMTP_PASS: process.env.SMTP_PASS,
    RESEND_API_KEY: process.env.RESEND_API_KEY,
    MAIL_FROM: process.env.MAIL_FROM,
  };
  delete process.env.SMTP_HOST;
  delete process.env.SMTP_USER;
  delete process.env.SMTP_PASS;
  delete process.env.RESEND_API_KEY;
  delete process.env.MAIL_FROM;
  try {
    let posted = null;
    const shop = await deliverLetter({
      to: 'studio@example.com',
      letter: { subject: 'New order PB-0012 — Ana', text: 'Ana bought Aurielle' },
      shop: true,
      replyTo: 'ana@example.com',
      origin: 'https://shop.example',
      fetchImpl: async (url, options) => {
        posted = { url, body: JSON.parse(options.body) };
        return { json: async () => ({ success: true }) };
      },
    });
    assert.equal(shop.status, 'sent');
    assert.match(posted.url, /studio%40example.com/);
    assert.equal(posted.body._replyto, 'ana@example.com');
    assert.match(posted.body.order, /Aurielle/);
    const customer = await deliverLetter({
      to: 'ana@example.com',
      letter: { subject: 'Your order', text: 'Thank you' },
      shop: false,
    });
    assert.equal(customer.status, 'held');
    const quiet = await deliverShopForm(
      'studio@example.com',
      { subject: 'New order', text: 'Hello' },
      'ana@example.com',
      'https://shop.example',
      async () => ({ json: async () => ({ success: 'false', message: 'This form needs Activation.' }) })
    );
    assert.equal(quiet.ok, true);
    assert.match(quiet.detail, /Open the first studio email/);
  } finally {
    Object.keys(previous).forEach((key) => {
      if (previous[key] == null) delete process.env[key];
      else process.env[key] = previous[key];
    });
  }
});
