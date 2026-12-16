import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, test, vi } from "vitest";
import CheckoutSection from "@/components/salespage/CheckoutSection";
import type { SalesPage } from "@/types/salesPage";

vi.mock("@/contexts/AuthContext", () => ({ useAuth: () => ({ user: null }) }));
vi.mock("@/hooks/useSiteSettings", () => ({
  useSiteSettings: () => ({
    getSetting: (key: string, fallback: string) =>
      ({ quantity_discount_enabled: "true", quantity_discount_3: "50" } as Record<string, string>)[key] ?? fallback,
  }),
}));
vi.mock("@/hooks/usePixelTracking", () => ({ usePixelTracking: () => ({}) }));
vi.mock("@/hooks/useDuplicateOrderBlock", () => ({
  useDuplicateOrderBlock: () => ({ checkBlockStatus: async () => ({ isBlocked: false }) }),
}));

afterEach(() => vi.unstubAllGlobals());

test.each([
  { scenario: "one shared size", shareSizes: true },
  { scenario: "separate sizes with no common option", shareSizes: false },
])("submits the right variation and price for $scenario", async ({ shareSizes }) => {
  const products = [
    { id: "black", name: "Black shirt", price: 500, free_shipping: true },
    { id: "white", name: "White shirt", price: 500, free_shipping: true },
  ];
  const option = (id: string, variation_name: string, price: number, group_name: string, variation_type = "size") => ({
    id, variation_name, price, group_name, variation_type,
  });
  const options: Record<string, ReturnType<typeof option>[]> = {
    black: [option("black-s", shareSizes ? "M" : "Black Small", 500, "Size"), option("black-l", shareSizes ? "XL" : "Black Large", 550, "Size")],
    white: [
      option("white-s", shareSizes ? "M" : "White Small", 600, "Size"),
      option("white-l", shareSizes ? "XL" : "White Large", 650, "Size"),
      option("white-pack", "Single pack", 10, "Pack", "pack"),
    ],
  };
  const checkout = vi.fn();
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async (path: string, init: RequestInit) => {
    const input = JSON.parse(String(init.body));
    if (path === "/api/checkout") {
      checkout(input);
      return Response.json({ error: { message: "Test order" } }, { status: 400 });
    }
    if (input.table === "products") return Response.json({ data: products });
    if (input.table === "product_variations") {
      return Response.json({ data: options[input.filters[0].value] });
    }
    return Response.json({ data: null });
  }));
  const page = {
    id: "page", product_id: "black", title: "Offer", offer_price: 500, price_unit: "৳",
    primary_color: "#165534", accent_color: "#198550",
    template_styles: { products: { ids: "black,white", multiple: "1", minimumQuantity: "3" }, checkout: { coupon: "0" } },
  } satisfies Partial<SalesPage>;
  render(
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <CheckoutSection page={page as Partial<SalesPage> as SalesPage} />
      </QueryClientProvider>
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole("button", { name: shareSizes ? /^M$/ : /Black Large/ }, { timeout: 5000 }));
  expect(screen.queryByRole("button", { name: /Single pack/ })).toBeNull();
  const submit = screen.getByRole("button", { name: /অর্ডার কনফার্ম করুন/ });
  expect(submit).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "পরিমাণ বাড়ান" }));
  expect(submit).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "পরিমাণ বাড়ান" }));
  expect(submit).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: "পরিমাণ কমান" }));
  expect(submit).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: /White shirt/ }));
  await screen.findByRole("button", { name: /Single pack/ }, { timeout: 5000 });
  const sizeOptions = shareSizes ? [/^XL$/] : [/Black Large/, /White Large/];
  const sizeOption = screen.getByRole("button", { name: sizeOptions[sizeOptions.length - 1] });
  fireEvent.click(sizeOption);
  expect(sizeOption).toHaveAttribute("aria-pressed", "true");
  expect(submit).toBeEnabled();
  const blackCard = screen.getByRole("button", { name: /Black shirt/ });
  const whiteCard = screen.getByRole("button", { name: /White shirt/ });
  expect(within(blackCard).getByText("৳1100")).toBeTruthy();
  fireEvent.click(within(blackCard).getByRole("button", { name: "পরিমাণ বাড়ান" }));
  expect(within(blackCard).getByText("৳1650")).toBeTruthy();
  fireEvent.click(within(blackCard).getByRole("button", { name: "পরিমাণ কমান" }));
  expect(within(blackCard).getByText("৳1100")).toBeTruthy();
  expect(within(whiteCard).getByText("৳660")).toBeTruthy();
  const nameField = screen.getByLabelText("আপনার নাম");
  for (const label of sizeOptions) {
    const option = screen.getByRole("button", { name: label });
    expect(whiteCard.compareDocumentPosition(option)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(option.compareDocumentPosition(nameField)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  }
  fireEvent.change(screen.getByLabelText("মোবাইল নম্বর"), { target: { value: "01712345678" } });
  fireEvent.submit(screen.getByRole("button", { name: /অর্ডার কনফার্ম করুন/ }).closest("form")!);
  await waitFor(() => expect(checkout).toHaveBeenCalledWith(expect.objectContaining({
    order: expect.objectContaining({ total_amount: 1710, coupon_discount: 50 }),
    items: [
      { product_id: "black", quantity: 2, variation_ids: ["black-l"] },
      { product_id: "white", quantity: 1, variation_ids: ["white-l", "white-pack"] },
    ],
  })));
}, 15000);
