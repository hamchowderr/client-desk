/**
 * Pausing a retainer's Stripe subscription with Stripe's pause_collection
 * (behavior "void"): Stripe keeps the subscription active and voids any
 * invoice made while paused, so nothing is charged. The store plugin that
 * sells the Retainer has no pause for Stripe subscriptions, so the desk sets
 * it on Stripe directly; the plugin only reads the subscription's status,
 * which stays active.
 */

/** A Stripe customer (cus_) or subscription (sub_) id, as a retainer's billing ref. */
export const STRIPE_REF = /^(cus|sub)_[A-Za-z0-9]+$/
export const isStripeRef = (ref: string | null | undefined): ref is string => STRIPE_REF.test(ref ?? '')

/**
 * A live subscription as Stripe has it. `nextChargeAt` is Stripe's own next
 * renewal and `anchor` its billing-cycle anchor, so pause dates follow
 * Stripe's calendar rather than the desk's copy of it.
 */
export type StripeSubscriptionPause = { id: string; pausedUntil: Date | null; nextChargeAt: Date; anchor: Date }

export interface PauseGateway {
  /**
   * The subscription behind a customer (cus_) or subscription (sub_) id, or
   * null when there is no live one. `prefer` picks one of a customer's
   * subscriptions (the one an invoice belongs to).
   */
  findSubscription(ref: string, prefer?: string | null): Promise<StripeSubscriptionPause | null>
  /** Void invoices until `resumesAt`; null lifts the pause. */
  setPause(subscriptionId: string, resumesAt: Date | null): Promise<void>
}

type StripeSub = {
  id: string
  status: string
  pause_collection: { resumes_at: number | null } | null
  billing_cycle_anchor: number
  current_period_end?: number
  items?: { data: { current_period_end?: number }[] }
}

const LIVE = new Set(['active', 'trialing', 'past_due'])

export class StripePauses implements PauseGateway {
  constructor(
    private readonly secretKey: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  private async call<T>(method: 'GET' | 'POST', path: string, form?: Record<string, string>): Promise<T> {
    const res = await this.fetchImpl(`https://api.stripe.com/v1${path}`, {
      method,
      headers: {
        authorization: `Bearer ${this.secretKey}`,
        ...(form && { 'content-type': 'application/x-www-form-urlencoded' }),
      },
      ...(form && { body: new URLSearchParams(form).toString() }),
    })
    if (!res.ok) {
      const detail = ((await res.json().catch(() => null)) as { error?: { message?: string } } | null)?.error?.message
      throw new Error(`Stripe ${method} ${path} answered ${res.status}${detail ? `: ${detail}` : ''}`)
    }
    return (await res.json()) as T
  }

  private static toPause(s: StripeSub): StripeSubscriptionPause {
    const at = s.pause_collection?.resumes_at
    // current_period_end sits on the subscription items in current API versions.
    const end = s.items?.data[0]?.current_period_end ?? s.current_period_end
    if (!end) throw new Error(`Stripe subscription ${s.id} has no current period end`)
    return {
      id: s.id,
      pausedUntil: s.pause_collection ? (at ? new Date(at * 1000) : new Date(8.64e15)) : null,
      nextChargeAt: new Date(end * 1000),
      anchor: new Date(s.billing_cycle_anchor * 1000),
    }
  }

  async findSubscription(ref: string, prefer?: string | null) {
    const id = ref.startsWith('sub_') ? ref : prefer?.startsWith('sub_') ? prefer : null
    if (id) {
      const s = await this.call<StripeSub>('GET', `/subscriptions/${encodeURIComponent(id)}`)
      return LIVE.has(s.status) ? StripePauses.toPause(s) : null
    }
    const list = await this.call<{ data: StripeSub[] }>(
      'GET',
      `/subscriptions?customer=${encodeURIComponent(ref)}&status=all&limit=10`,
    )
    const live = list.data.filter((s) => LIVE.has(s.status))
    if (live.length > 1) throw new Error(`Stripe customer ${ref} has ${live.length} live subscriptions; link the retainer to one (sub_…)`)
    return live[0] ? StripePauses.toPause(live[0]) : null
  }

  async setPause(subscriptionId: string, resumesAt: Date | null) {
    const form: Record<string, string> = resumesAt
      ? { 'pause_collection[behavior]': 'void', 'pause_collection[resumes_at]': String(Math.floor(resumesAt.getTime() / 1000)) }
      : { pause_collection: '' }
    await this.call('POST', `/subscriptions/${encodeURIComponent(subscriptionId)}`, form)
  }
}

let configured: PauseGateway | null | undefined

/** Stripe from the environment (STRIPE_SECRET_KEY, a restricted key with Subscriptions write), or null. */
export function pausesFromEnv(): PauseGateway | null {
  if (configured !== undefined) return configured
  const key = process.env.STRIPE_SECRET_KEY
  configured = key ? new StripePauses(key) : null
  return configured
}

/** Tests swap in a fake. */
export function setPauseGateway(g: PauseGateway | null | undefined) {
  configured = g
}
