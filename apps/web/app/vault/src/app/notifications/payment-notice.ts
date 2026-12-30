export const paymentNoticeText = $localize`:@@paymentNoticeText:You have a payment to review.`;
export const paymentDetailPath = '/personal/debts/detail';

const referencePattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export function isPaymentReference(reference: unknown): reference is string {
  return typeof reference === 'string' && reference.length === 36 && referencePattern.test(reference);
}
