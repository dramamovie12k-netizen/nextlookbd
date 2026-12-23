import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import CourierActions from "@/components/admin/CourierActions";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@/integrations/cloudflare/client", () => ({ api: { functions: { invoke } } }));
const order = { id: "12d2cc9c-cea4-4b64-a716-464292133e80", status: "pending" };
function show() {
  render(<QueryClientProvider client={new QueryClient()}>
    <CourierActions order={order} />
  </QueryClientProvider>);
  expect(invoke).not.toHaveBeenCalled();
  expect(screen.queryByText("Pathao")).toBeNull();
  expect(screen.queryByText("Send to Steadfast")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  expect(screen.getByRole("dialog")).toBeInTheDocument();
  expect(invoke).not.toHaveBeenCalled();
  return screen.getByRole("button", { name: /Send to Steadfast/ });
}
afterEach(() => { cleanup(); invoke.mockReset(); });

it("sends directly once on a double click, from the picker without an invoice check", async () => {
  invoke.mockResolvedValueOnce({ data: { success: true, consignmentId: "45", trackingCode: "TEST45" } });
  const send = show();
  fireEvent.click(send);
  fireEvent.click(send);
  expect(await screen.findByText("TEST45")).toBeInTheDocument();
  expect(invoke).toHaveBeenCalledExactlyOnceWith("send-to-courier", { body: { orderId: order.id, courier: "steadfast" } });
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("allows a manual retry after a rejection without a verification request", async () => {
  invoke.mockResolvedValueOnce({ error: new Error("Rejected") });
  const send = show();
  fireEvent.click(send);
  await waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(send).toBeEnabled());
  invoke.mockResolvedValueOnce({ data: { success: true, consignmentId: "46" } });
  fireEvent.click(send);
  expect(await screen.findByText("46")).toBeInTheDocument();
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("only shows location inputs when Pathao is selected", async () => {
  invoke.mockResolvedValueOnce({ data: { success: true, consignmentId: "47" } });
  show();
  expect(screen.queryByLabelText("City ID")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Pathao" }));
  const send = screen.getByRole("button", { name: "Send to Pathao" });
  expect(send).toBeDisabled();
  fireEvent.change(screen.getByLabelText("City ID"), { target: { value: "1" } });
  fireEvent.change(screen.getByLabelText("Zone ID"), { target: { value: "2" } });
  fireEvent.click(send);
  expect(await screen.findByText("47")).toBeInTheDocument();
  expect(invoke).toHaveBeenCalledExactlyOnceWith("send-to-courier", {
    body: { orderId: order.id, courier: "pathao", pathaoCityId: 1, pathaoZoneId: 2 },
  });
});
