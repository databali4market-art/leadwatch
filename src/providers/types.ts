/** Společný tvar zprávy, na který se převádí Microsoft Graph i Gmail API. */
export interface MailMessage {
  id: string;
  folder: 'inbox' | 'sent';
  from: string;
  replyTo?: string;
  to: string[];
  subject: string;
  body: string;
  receivedAt: Date;
}
export interface MailboxRef { id: string; tenant_id: string; address: string; purpose: 'intake' | 'agent'; user_id: string | null; cursor: string | null }
export interface MailProvider {
  /** Změny od kurzoru; kurzor se ukládá až po zpracování stránky. */
  fetchChanges(mailbox: MailboxRef): Promise<{ messages: MailMessage[]; nextCursor: string }>;
}
