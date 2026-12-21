// The order ID exists at creation. Keep the merchant invoice stable across retries.
export function courierInvoice(orderId: string) {
  return orderId.slice(0, 8).toUpperCase();
}
