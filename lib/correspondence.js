const { validEmail } = require('./orders');

function smtpReady() {
  return Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
}

function mailHost() {
  const host = String(process.env.SMTP_HOST || '').trim();
  if (host.toLowerCase() === 'smpt.hostinger.com') return 'smtp.hostinger.com';
  return host;
}

function resendReady() {
  return Boolean(process.env.RESEND_API_KEY && process.env.MAIL_FROM);
}

function mailConfigured() {
  return smtpReady() || resendReady();
}

function fromAddress() {
  return String(process.env.MAIL_FROM || process.env.SMTP_USER || '').trim();
}

function formDelivered(data) {
  return Boolean(data) && (data.success === true || String(data.success) === 'true');
}

function enquiryLetter(note, inbox) {
  const name = String((note && note.name) || 'there');
  const topic = String((note && note.topic) || 'your note');
  return {
    subject: 'We received your note — Petite Botanicals',
    text: [
      'Hello ' + name + ',',
      '',
      'Thank you for writing to Petite Botanicals about ' + topic + '. We have your note, and we will reply to this email address.',
      '',
      'We will not add you to a mailing list.',
      '',
      'Petite Botanicals',
      inbox,
    ].join('\n'),
  };
}

function mailReason(err) {
  return String(err && err.message ? err.message : 'The letter was not sent.').replace(/\s+/g, ' ').slice(0, 180);
}

async function deliverEnquiry({ note, inbox, origin, studioLetter, send }) {
  if (!mailConfigured()) return { ok: false, copy: false, detail: 'The studio mailbox settings are missing.' };
  if (!validEmail(inbox) || !validEmail(note && note.email)) {
    return { ok: false, copy: false, detail: 'The studio address could not be used.' };
  }
  const handoff = send || ((args) => deliverLetter(args));
  const studio = await handoff({
    to: inbox,
    letter: studioLetter,
    replyTo: note.email,
    origin,
  });
  if (!studio || studio.status !== 'sent') {
    return { ok: false, copy: false, detail: (studio && studio.detail) || 'The letter was not sent.' };
  }
  const receipt = await handoff({
    to: note.email,
    letter: enquiryLetter(note, inbox),
    replyTo: inbox,
    origin,
  });
  return {
    ok: true,
    copy: Boolean(receipt && receipt.status === 'sent'),
    detail: 'studio: ' + (studio.detail || '') + ' | copy: ' + ((receipt && receipt.detail) || ''),
  };
}

async function sendViaProvider({ to, subject, text, replyTo }) {
  if (smtpReady()) {
    const nodemailer = require('nodemailer');
    const port = Number(process.env.SMTP_PORT) || 587;
    const transport = nodemailer.createTransport({
      host: mailHost(),
      port,
      secure: port === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
    const started = Date.now();
    const info = await transport.sendMail({
      from: String(process.env.SMTP_USER || '').trim(),
      to,
      subject,
      text,
      replyTo: replyTo || undefined,
    });
    const accepted = (info.accepted || []).length;
    const rejected = (info.rejected || []).length;
    const detail = [
      String(info.response || '').replace(/\s+/g, ' ').slice(0, 160),
      'accepted ' + accepted,
      'rejected ' + rejected,
      Math.round((Date.now() - started) / 1000) + 's',
    ].join(' · ');
    if (!accepted || rejected) return { ok: false, detail };
    return { ok: true, detail };
  }
  if (resendReady()) {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + process.env.RESEND_API_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: fromAddress(),
        to: [to],
        subject,
        text,
        reply_to: replyTo || undefined,
      }),
      signal: AbortSignal.timeout(12000),
    });
    if (!response.ok) return { ok: false, detail: 'The mail service did not accept the letter.' };
    return { ok: true, detail: 'email' };
  }
  return { ok: false, detail: '' };
}

async function deliverShopForm(inbox, letter, replyTo, origin, fetchImpl) {
  const send = fetchImpl || fetch;
  const response = await send('https://formsubmit.co/ajax/' + encodeURIComponent(inbox), {
    method: 'POST',
    headers: Object.assign(
      {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      origin
        ? { Origin: origin, Referer: String(origin).replace(/\/$/, '') + '/checkout' }
        : {}
    ),
    body: JSON.stringify({
      name: 'Petite Botanicals orders',
      email: replyTo || inbox,
      _replyto: replyTo || inbox,
      _subject: letter.subject,
      _template: 'box',
      _captcha: 'false',
      order: letter.text,
    }),
    signal: AbortSignal.timeout(12000),
  });
  const data = await response.json().catch(() => ({}));
  const message = String(data.message || '');
  const accepted = data.success === true || String(data.success) === 'true' || /activat/i.test(message);
  if (!accepted) return { ok: false, detail: 'The studio inbox did not accept the notice.' };
  if (/activat/i.test(message)) {
    return { ok: true, detail: 'Open the first studio email once so later order notices arrive.' };
  }
  return { ok: true, detail: 'studio inbox' };
}

async function deliverLetter({ to, letter, shop, replyTo, origin, fetchImpl }) {
  if (!validEmail(to)) return { status: 'held', detail: 'No email address on the order.' };
  if (mailConfigured()) {
    try {
      const sent = await sendViaProvider({
        to,
        subject: letter.subject,
        text: letter.text,
        replyTo: replyTo || '',
      });
      if (sent.ok) return { status: 'sent', detail: sent.detail };
      console.error('Could not send mail to ' + to + ': ' + (sent.detail || 'rejected'));
      return { status: 'failed', detail: sent.detail || 'The letter was not sent.' };
    } catch (err) {
      const detail = mailReason(err);
      console.error('Could not send mail to ' + to + ': ' + detail);
      return { status: 'failed', detail };
    }
  }
  if (shop) {
    try {
      const handed = await deliverShopForm(to, letter, replyTo, origin, fetchImpl);
      if (handed.ok) return { status: 'sent', detail: handed.detail };
      return { status: 'failed', detail: handed.detail };
    } catch (err) {
      return { status: 'failed', detail: 'The studio inbox did not accept the notice.' };
    }
  }
  return { status: 'held', detail: 'Saved on the order. Open it in your email to send it.' };
}

module.exports = {
  smtpReady,
  mailHost,
  resendReady,
  mailConfigured,
  formDelivered,
  enquiryLetter,
  deliverEnquiry,
  deliverShopForm,
  deliverLetter,
};
