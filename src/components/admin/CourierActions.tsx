import { useState } from "react";
import { useIsMutating, useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, Loader2, Truck } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { api } from "@/integrations/cloudflare/client";
import { courierInvoice } from "../../../shared/courierInvoice";

interface Order {
  id: string;
  status: string;
  courier_id?: string;
  courier_consignment_id?: string;
  courier_tracking_code?: string;
  courier_sent_at?: string;
}
type Booking = { courier: "steadfast" } | { courier: "pathao"; pathaoCityId: number; pathaoZoneId: number };

export default function CourierActions({ order }: { order: Order }) {
  const client = useQueryClient();
  const [pathaoOpen, setPathaoOpen] = useState(false);
  const [city, setCity] = useState("");
  const [zone, setZone] = useState("");
  const invoice = courierInvoice(order.id);
  const mutationKey = ["dispatch", order.id];
  const busy = useIsMutating({ mutationKey }) > 0;
  const booking = useMutation({
    mutationKey,
    retry: false,
    mutationFn: async (details: Booking) => {
      const { data, error } = await api.functions.invoke("send-to-courier", {
        body: { orderId: order.id, ...details },
      });
      if (error) throw error;
      if (!data?.success || !data.consignmentId) throw new Error("বুকিং নিশ্চিত হয়নি। কুরিয়ার ড্যাশবোর্ড দেখুন।");
      return data;
    },
    onSuccess: (data, details) => {
      setPathaoOpen(false);
      client.setQueryData<Order[]>(["adminOrders"], rows => rows?.map(row => row.id !== order.id ? row : {
        ...row, status: "shipped", courier_id: data.courier || details.courier,
        courier_consignment_id: data.consignmentId, courier_tracking_code: data.trackingCode,
      }));
      toast.success(`#${invoice} · ${data.message} · ${data.trackingCode || data.consignmentId}`);
    },
    onError: error => toast.error(`#${invoice} · ${error.message}`),
    onSettled: () => client.invalidateQueries({ queryKey: ["adminOrders"] }),
  });

  const sent = order.courier_id || order.courier_consignment_id || order.courier_tracking_code || order.courier_sent_at;
  if (sent || booking.isSuccess) {
    const reference = order.courier_tracking_code || order.courier_consignment_id || booking.data?.trackingCode || booking.data?.consignmentId;
    return <div className="text-xs text-green-700">
      <span className="inline-flex items-center gap-1 font-semibold"><Check className="h-4 w-4" /> Sent · {order.courier_id || booking.variables?.courier}</span>
      <div className="select-all">{reference}</div>
    </div>;
  }
  if (!["pending", "confirmed", "processing"].includes(order.status)) return <span>—</span>;

  const send = (details: Booking) => {
    if (!client.isMutating({ mutationKey })) booking.mutate(details);
  };
  const valid = [city, zone].every(value => /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)));
  return (
    <div className="flex flex-wrap items-center gap-1">
      <Button type="button" size="sm" disabled={busy} onClick={() => send({ courier: "steadfast" })}>
        {busy ? <Loader2 className="mr-1 h-4 w-4 animate-spin" /> : <Truck className="mr-1 h-4 w-4" />}
        Send to Steadfast
      </Button>
      <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setPathaoOpen(true)}>Pathao</Button>
      {pathaoOpen && <Dialog open onOpenChange={setPathaoOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>পাঠাও কুরিয়ার · #{invoice}</DialogTitle>
            <DialogDescription>ডেলিভারি ঠিকানার City ও Zone ID দিন।</DialogDescription>
          </DialogHeader>
          <label>Pathao City ID<Input inputMode="numeric" value={city} onChange={event => setCity(event.target.value)} /></label>
          <label>Pathao Zone ID<Input inputMode="numeric" value={zone} onChange={event => setZone(event.target.value)} /></label>
          <Button type="button" disabled={busy || !valid} onClick={() => send({
            courier: "pathao", pathaoCityId: Number(city), pathaoZoneId: Number(zone),
          })}>Send to Pathao</Button>
        </DialogContent>
      </Dialog>}
    </div>
  );
}
