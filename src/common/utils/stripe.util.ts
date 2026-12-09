import * as crypto from 'crypto';

export interface StripeLineItem {
  name: string;
  amountMajor: number;
  currency: string;
}

export async function createStripeCheckoutSession(params: {
  secretKey: string;
  lineItems: StripeLineItem[];
  successUrl: string;
  cancelUrl: string;
  customerEmail?: string;
  metadata: Record<string, string>;
}): Promise<{ id: string; url: string }> {
  const body = new URLSearchParams();
  body.append('mode', 'payment');
  body.append('success_url', params.successUrl);
  body.append('cancel_url', params.cancelUrl);
  if (params.customerEmail) {
    body.append('customer_email', params.customerEmail);
  }

  params.lineItems.forEach((item, idx) => {
    const unitAmount = Math.max(50, Math.round(item.amountMajor * 100));
    body.append(`line_items[${idx}][price_data][currency]`, (item.currency || 'usd').toLowerCase());
    body.append(`line_items[${idx}][price_data][product_data][name]`, item.name);
    body.append(`line_items[${idx}][price_data][unit_amount]`, String(unitAmount));
    body.append(`line_items[${idx}][quantity]`, '1');
  });

  Object.entries(params.metadata || {}).forEach(([k, v]) => {
    body.append(`metadata[${k}]`, String(v));
  });

  const res = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${params.secretKey}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: body.toString(),
  });

  const data: any = await res.json();
  if (!res.ok) {
    throw new Error(data?.error?.message || 'Failed to create Stripe Checkout session');
  }
  return { id: data.id, url: data.url };
}

export function verifyStripeWebhookSignature(
  rawBody: Buffer | string,
  signatureHeader: string,
  webhookSecret: string,
): boolean {
  if (!signatureHeader || !webhookSecret) return false;
  const parts = signatureHeader.split(',').reduce((acc: Record<string, string>, part) => {
    const [k, v] = part.split('=');
    if (k && v) acc[k.trim()] = v.trim();
    return acc;
  }, {});

  const timestamp = parts['t'];
  const expectedSig = parts['v1'];
  if (!timestamp || !expectedSig) return false;

  const payload = typeof rawBody === 'string' ? rawBody : rawBody.toString('utf8');
  const signedPayload = `${timestamp}.${payload}`;
  const computed = crypto
    .createHmac('sha256', webhookSecret)
    .update(signedPayload, 'utf8')
    .digest('hex');

  try {
    return crypto.timingSafeEqual(Buffer.from(computed, 'hex'), Buffer.from(expectedSig, 'hex'));
  } catch {
    return false;
  }
}
