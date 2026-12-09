import type { MailDraftInput } from '@kimino/core';
import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import type {
  ImapClientFactory,
  ImapClientLike,
  ResolvedMailAccount,
  SmtpClientFactory,
  SmtpSendOptions,
  SmtpTransportLike,
} from './types.js';

/**
 * Default production `ImapFlow` factory (`logger: false` to avoid leaking payloads or noise).
 */
export const defaultImapClientFactory: ImapClientFactory = (
  account: ResolvedMailAccount,
): ImapClientLike => {
  const client = new ImapFlow({
    host: account.imap.host,
    port: account.imap.port,
    secure: account.imap.secure,
    auth: {
      user: account.imap.user,
      pass: account.imap.password,
    },
    logger: false,
  });
  return client as unknown as ImapClientLike;
};

/**
 * Default production `nodemailer` SMTP transport factory.
 */
export const defaultSmtpClientFactory: SmtpClientFactory = (
  account: ResolvedMailAccount,
): SmtpTransportLike => {
  if (!account.smtp) {
    throw new Error(`Account "${account.id}" has no SMTP configuration`);
  }

  const transporter = nodemailer.createTransport({
    host: account.smtp.host,
    port: account.smtp.port,
    secure: account.smtp.secure,
    auth: {
      user: account.smtp.user,
      pass: account.smtp.password,
    },
  });

  return {
    async sendMail(options: SmtpSendOptions): Promise<{ messageId: string }> {
      const info = await transporter.sendMail({
        from: options.from,
        to: options.to.join(', '),
        ...(options.cc && options.cc.length > 0 ? { cc: options.cc.join(', ') } : {}),
        subject: options.subject,
        text: options.text,
        ...(options.inReplyTo ? { inReplyTo: options.inReplyTo } : {}),
      });
      return {
        messageId: typeof info.messageId === 'string' ? info.messageId : '',
      };
    },
    close(): void {
      transporter.close();
    },
  };
};

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

/**
 * Builds an RFC 2822 MIME draft message suitable for `IMAP APPEND` into `Drafts`
 * (never transmitted externally over SMTP).
 */
export function buildRfc822DraftMime(
  fromAddress: string,
  draft: MailDraftInput,
  createdAt: Date,
  draftId: string,
): string {
  const lines: string[] = [
    `From: ${sanitizeHeaderValue(fromAddress)}`,
    `To: ${draft.to.map(sanitizeHeaderValue).join(', ')}`,
  ];

  if (draft.cc && draft.cc.length > 0) {
    lines.push(`Cc: ${draft.cc.map(sanitizeHeaderValue).join(', ')}`);
  }

  lines.push(`Subject: ${sanitizeHeaderValue(draft.subject)}`);
  lines.push(`Date: ${createdAt.toUTCString()}`);
  lines.push(`Message-ID: <${sanitizeHeaderValue(draftId)}@kimino.draft.local>`);

  if (draft.inReplyToMessageId) {
    lines.push(`In-Reply-To: ${sanitizeHeaderValue(draft.inReplyToMessageId)}`);
  }

  lines.push('MIME-Version: 1.0');
  lines.push('Content-Type: text/plain; charset=utf-8');
  lines.push('Content-Transfer-Encoding: 8bit');
  lines.push('');
  lines.push(draft.textBody.replace(/\r?\n/g, '\r\n'));

  return lines.join('\r\n');
}
