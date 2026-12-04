/** "+265991234567" -> "**********567": only the last 3 digits stay visible. For logs and stored responses. */
export function maskPhone(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const visible = phone.slice(-3);
  return `${'*'.repeat(Math.max(phone.length - 3, 0))}${visible}`;
}
