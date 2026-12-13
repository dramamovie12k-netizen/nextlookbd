export const quantityDiscountTiers = [
  { quantity: 2, key: "quantity_discount_2" },
  { quantity: 3, key: "quantity_discount_3" },
  { quantity: 4, key: "quantity_discount_4" },
] as const;

export function parseQuantityDiscount(value: string): number | null {
  const text = value.trim();
  if (!text) return 0;
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return null;
  const amount = Number(text);
  return Number.isFinite(amount) ? amount : null;
}

export function checkoutDiscounts(
  subtotal: number,
  quantity: number,
  getSetting: (key: string) => string | undefined,
  coupon?: { type: string; value: number } | null,
) {
  const tier = quantityDiscountTiers.find(entry => entry.quantity === quantity);
  const quantityDiscount = tier && getSetting("quantity_discount_enabled") === "true"
    ? Math.min(subtotal, parseQuantityDiscount(getSetting(tier.key) ?? "") ?? 0)
    : 0;
  const couponAmount = !coupon || coupon.type === "free_shipping" ? 0
    : coupon.type === "percentage" ? Math.round(subtotal * coupon.value / 100) : coupon.value;
  const couponDiscount = Math.min(Math.max(0, subtotal - quantityDiscount), Math.max(0, couponAmount));
  return { quantityDiscount, couponDiscount, totalDiscount: quantityDiscount + couponDiscount };
}
