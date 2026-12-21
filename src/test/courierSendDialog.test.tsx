import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import CourierSendDialog from "@/components/admin/CourierSendDialog";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@/integrations/cloudflare/client", () => ({ api: { functions: { invoke } } }));
const order = { id: "12d2cc9c-cea4-4b64-a716-464292133e80", customer_name: "Test", customer_phone: "01700000000",
  customer_address: "Test", customer_city: "Dhaka", total_amount: 500 };
function show() {
  const client = new QueryClient();
  render(<QueryClientProvider client={client}>
    <CourierSendDialog open order={order} onOpenChange={vi.fn()} />
  </QueryClientProvider>);
  return screen.getByRole("button", { name: /Steadfast Courier/ });
}
afterEach(() => { cleanup(); invoke.mockReset(); });

it("prepares the invoice automatically and books only on an explicit click", async () => {
  invoke.mockResolvedValueOnce({ data: { ready: true, invoice: "12D2CC9C" } })
    .mockResolvedValueOnce({ data: { success: true } });
  const send = show();
  expect(send).toBeDisabled();
  await waitFor(() => expect(send).toBeEnabled());
  expect(invoke).toHaveBeenCalledExactlyOnceWith("check-steadfast-invoice", { body: { orderId: order.id } });
  await act(async () => { fireEvent.click(send); });
  expect(invoke).toHaveBeenLastCalledWith("send-to-courier", { body: { orderId: order.id, courier: "steadfast" } });
});

it("blocks a second booking when the first attempt cannot be verified", async () => {
  invoke.mockResolvedValueOnce({ error: { message: "Unconfirmed", status: 409 } });
  const send = show();
  await screen.findByText("Unconfirmed");
  expect(send).toBeDisabled();
  await act(async () => { fireEvent.click(send); });
  expect(invoke).toHaveBeenCalledTimes(1);
});
