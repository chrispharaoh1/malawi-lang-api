/** "+265991234567" -> "**********567": only the last 3 digits stay visible. For logs and stored responses. */
export function maskPhone(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const visible = phone.slice(-3);
  return `${'*'.repeat(Math.max(phone.length - 3, 0))}${visible}`;
}

/** "jane.banda@example.mw" -> "ja***@example.mw": for logs, where the address is not needed. */
export function maskEmail(email: string | null | undefined): string | null {
  if (!email) return null;
  const at = email.lastIndexOf('@');
  if (at < 1) return '***';
  return `${email.slice(0, Math.min(2, at))}***${email.slice(at)}`;
}
