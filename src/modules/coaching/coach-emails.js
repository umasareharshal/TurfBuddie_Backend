/**
 * Emails to coaches about their application and account. Sending never fails the request:
 * each function returns whether the email went out, and logs a warning when it did not.
 */
import { sendEmail } from '#src/infrastructure/mailer.js';

const escape = (value) =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );

function layout(title, paragraphs, button) {
  const body = paragraphs
    .map((p) => `<p style="margin:0 0 14px;font-size:14px;color:#374151;line-height:1.6">${p}</p>`)
    .join('');
  const action = button
    ? `<a href="${escape(button.url)}" style="display:inline-block;margin-top:6px;background:#16a34a;color:#fff;text-decoration:none;padding:12px 24px;border-radius:8px;font-weight:700">${escape(button.label)}</a>`
    : '';
  return `<div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;border:1px solid #e5e7eb;border-radius:12px;overflow:hidden">
<div style="background:#15803d;padding:20px 24px"><p style="margin:0;color:#fff;font-size:18px;font-weight:700">${escape(title)}</p></div>
<div style="padding:24px">${body}${action}
<p style="margin:24px 0 0;font-size:12px;color:#9ca3af">TurfBuddie Coaching</p></div></div>`;
}

async function send(log, { to, subject, title, lines, button }) {
  const html = layout(title, lines.map(escape), button);
  const text = [...lines, ...(button ? [`${button.label}: ${button.url}`] : [])].join('\n\n');
  try {
    await sendEmail({ to, subject, html, text });
    return true;
  } catch (err) {
    log?.warn({ err, subject }, 'Coach email could not be sent');
    return false;
  }
}

export const coachEmails = {
  applicationReceived: (log, { to, name }) =>
    send(log, {
      to,
      subject: 'We received your TurfBuddie coach application',
      title: 'Application received',
      lines: [
        `Hi ${name},`,
        'Thanks for applying to coach on TurfBuddie. Our team will check your details and ID, usually within 2 working days.',
        'We will email you when your profile is approved, with a link to set your password.',
      ],
    }),

  approved: (log, { to, name, passwordLink }) =>
    send(log, {
      to,
      subject: 'Your TurfBuddie coach profile is live',
      title: 'Welcome to TurfBuddie Coaching',
      lines: [
        `Hi ${name},`,
        'Your coach profile has been approved and is now visible to players in the TurfBuddie app.',
        `Set your password with the button below, then log in with this email (${to}). The link works once.`,
      ],
      button: { label: 'Set your password', url: passwordLink },
    }),

  passwordLink: (log, { to, name, passwordLink }) =>
    send(log, {
      to,
      subject: 'Set your TurfBuddie coach password',
      title: 'Set your password',
      lines: [
        `Hi ${name},`,
        `Use the button below to set your password, then log in with this email (${to}).`,
      ],
      button: { label: 'Set your password', url: passwordLink },
    }),

  rejected: (log, { to, name, reason }) =>
    send(log, {
      to,
      subject: 'Your TurfBuddie coach application',
      title: 'Application not approved',
      lines: [
        `Hi ${name},`,
        'Thank you for applying. We could not approve your coach profile this time.',
        `Reason: ${reason}`,
        'You are welcome to apply again once this is resolved.',
      ],
    }),

  suspended: (log, { to, name, reason }) =>
    send(log, {
      to,
      subject: 'Your TurfBuddie coach profile is paused',
      title: 'Profile paused',
      lines: [
        `Hi ${name},`,
        'Your coach profile is no longer shown in the TurfBuddie app.',
        `Reason: ${reason}`,
        'Please contact the TurfBuddie team if you have questions.',
      ],
    }),

  reinstated: (log, { to, name }) =>
    send(log, {
      to,
      subject: 'Your TurfBuddie coach profile is live again',
      title: 'Profile restored',
      lines: [`Hi ${name},`, 'Your coach profile is visible in the TurfBuddie app again.'],
    }),
};
