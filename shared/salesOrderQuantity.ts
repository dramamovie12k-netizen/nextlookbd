export const maxMinimumOrderQuantity = 1000;

export function parseMinimumOrderQuantity(value: string | undefined): number | null {
  if (!value || !/^\d+$/.test(value)) return null;
  const quantity = Number(value);
  return quantity >= 1 && quantity <= maxMinimumOrderQuantity ? quantity : null;
}

export function getMinimumOrderQuantity(settings?: { minimumQuantity?: string; minimumTwo?: string }): number {
  return parseMinimumOrderQuantity(settings?.minimumQuantity) ?? (settings?.minimumTwo === "1" ? 2 : 1);
}
